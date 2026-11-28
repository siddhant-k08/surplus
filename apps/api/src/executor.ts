import {
    createPublicClient, createWalletClient, http, erc20Abi, keccak256, parseEventLogs, parseTransaction,
    WaitForTransactionReceiptTimeoutError,
    type Hash, type TransactionReceipt,
} from "viem";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import {
    buildSwap, comparePositions, minOut,
    type PositionReconciliation, type Quote, type SwapOrder,
} from "@surplus/core";
import { MemoryJournal, type ExecutionJournal, type ExecutionRecord } from "./journal";
import { log, errorFields } from "./log";

/** Six decimals, for a message a person reads. Money is compared as integers everywhere else. */
const formatUsdcMinor = (v: bigint): string => {
    const neg = v < 0n;
    const abs = neg ? -v : v;
    return `${neg ? "-" : ""}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, "0")}`;
};

/**
 * Sending real swaps.
 *
 * One transaction per `SwapOrder`, which is why the plan merges legs that buy the same token: paying gas
 * once per token instead of once per theme. The ledger still records one fill per leg, so a position
 * stays attributable to the themes that funded it.
 *
 * This is the only place in the project that can lose money irreversibly, so it is built to refuse:
 *
 * - it will not construct without `MAINNET_ENABLED` and a spend cap
 * - it checks allowance and balance before sending, rather than discovering them in a revert
 * - it simulates the swap first, so a revert costs nothing and is read before it is paid for
 * - it approves exactly what the order needs, never an unlimited allowance
 * - it books a fill only from a confirmed receipt with status success, never from a submitted hash
 * - it books what that receipt shows arriving in the wallet, never what the route expected to deliver
 * - the spend cap is counted in storage, so it is one cap however many instances are running
 *
 * The ordering around the send is the part that matters most. The transaction is signed first, which
 * fixes its hash without putting it on the chain, and the hash is written to the journal before it is
 * broadcast. A process that dies anywhere after that can ask the chain what became of a transaction it
 * knows it signed. Sending first and recording after would leave a gap in which money moves and nothing
 * remembers, and no care inside the function closes that gap.
 */

/** One ERC-20 transfer, as a receipt records it. */
export interface TokenTransfer {
    token: `0x${string}`;
    from: `0x${string}`;
    to: `0x${string}`;
    value: bigint;
}

export interface ChainReceipt {
    status: "success" | "reverted";
    gasUsed: bigint;
    /** Every ERC-20 transfer the transaction made. How a fill is measured. */
    transfers: readonly TokenTransfer[];
    /** The block it landed in. Reads that must see it are pinned at or after this block. */
    blockNumber?: bigint;
}

const toReceipt = (receipt: TransactionReceipt): ChainReceipt => ({
    status: receipt.status,
    gasUsed: receipt.gasUsed,
    transfers: parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs }).map((l) => ({
        token: l.address,
        from: l.args.from,
        to: l.args.to,
        value: l.args.value,
    })),
    blockNumber: receipt.blockNumber,
});

/**
 * Runs a read pinned to `block`, retrying while the node answering has not reached it yet.
 *
 * An RPC is often a pool of nodes that are not in step. On 28 Nov 2026 an approval confirmed and, within
 * the second, both the simulation and the allowance check were answered by a node that had not seen it:
 * the simulation reverted TRANSFER_FROM_FAILED and the check said there was nothing to withdraw. A read
 * pinned to the approval's block cannot be answered from before it; a node that lacks the block says so,
 * and that is retried. A revert is an answer and is never retried.
 */
export async function pinnedTo<T>(block: bigint | undefined, read: (block?: bigint) => Promise<T>): Promise<T> {
    if (block === undefined) return read(undefined);
    let last: unknown;
    for (let attempt = 0; attempt < 8; attempt++) {
        try {
            return await read(block);
        } catch (e) {
            if (/revert/i.test(e instanceof Error ? e.message : String(e))) throw e;
            last = e;
            await new Promise((r) => setTimeout(r, 400));
        }
    }
    throw last;
}

/**
 * The chain, as narrowly as this needs it.
 *
 * An interface rather than viem's clients directly, so the ordering above can be tested without a
 * network: the failure this is built around is a crash between two calls, which is not something a
 * real node helps you reproduce.
 */
export interface ChainAccess {
    readUsdc(fn: "balanceOf" | "allowance", args: readonly `0x${string}`[]): Promise<bigint>;
    approve(spender: `0x${string}`, amount: bigint): Promise<Hash>;
    /** Throws when the call would revert. Costs nothing. */
    simulate(tx: { to: `0x${string}`; data: `0x${string}` }, atBlock?: bigint): Promise<void>;
    /** Signs without broadcasting, so the hash is known before the chain is. */
    sign(tx: { to: `0x${string}`; data: `0x${string}` }, atBlock?: bigint): Promise<{ hash: Hash; raw: `0x${string}` }>;
    broadcast(raw: `0x${string}`): Promise<Hash>;
    /**
     * Waits for the receipt, for at most `timeoutMs`. Throws `ReceiptTimeout` when it runs out, which
     * says nothing about the transaction except that it has not confirmed yet.
     */
    waitFor(hash: Hash, timeoutMs?: number): Promise<ChainReceipt>;
    /** The receipt if the chain has one, or null if it has never seen the transaction. */
    receiptFor(hash: Hash): Promise<ChainReceipt | null>;
    /** Native balance, for gas. A wallet with USDC and no ETH cannot send anything. */
    nativeBalance(): Promise<bigint>;
    /** Units of any token the wallet holds. The chain's own answer, for reconciliation. */
    tokenBalance(token: `0x${string}`): Promise<bigint>;
    /** A sale sends the token, not USDC, so the router needs an allowance on the token itself. */
    tokenAllowance(token: `0x${string}`, spender: `0x${string}`): Promise<bigint>;
    approveToken(token: `0x${string}`, spender: `0x${string}`, amount: bigint): Promise<Hash>;
    /** Which chain is actually on the other end of the RPC. */
    chainId(): Promise<number>;
    /**
     * How many transactions from this wallet have confirmed, which is the next nonce the chain will
     * accept. Optional so a fake chain need not have one; without it no swap is ever declared dead.
     */
    confirmedNonce?(): Promise<number>;
}

/**
 * How long a receipt is waited for. The function host stops a request at 60 s, so a wait has to end
 * first or the process is killed mid-request. A swap that has not confirmed by then stays in the
 * journal with its hash, and the next call picks it up.
 */
export const FILL_WAIT_MS = 40_000;
/**
 * Recovery runs before anything is served, sales included. A swap stuck there must cost a cold start a
 * few seconds, not the whole request: waiting longer than the host allows would take every route down.
 */
export const RECOVERY_WAIT_MS = 10_000;
/**
 * How long the sending lease lasts before it must be renewed. Longer than the host's 60 s request limit,
 * so it outlives any one request that holds it, and short enough that a process killed while holding it
 * stops the wallet for a minute and a half rather than for good. Renewed before every order.
 */
export const LEASE_MS = 90_000;

/** Said when another request is sending from the wallet. Nothing was sent by this one. */
export const WALLET_BUSY =
    "another swap is being sent from the trading wallet right now; nothing was sent. Try again in a minute";

/** An approval comes before the swap in the same request, so it gets a smaller share of the 60 s. */
export const APPROVAL_WAIT_MS = 15_000;
/** Between the two receipt reads that have to agree before a swap is declared dead. */
const DEAD_RECHECK_MS = 3_000;

/** The receipt did not arrive in time. The transaction may still confirm. */
export class ReceiptTimeout extends Error {
    constructor(readonly hash: Hash, readonly waitedMs: number) {
        super(`no receipt for ${hash} after ${Math.round(waitedMs / 1000)} s; it may still confirm, and the next attempt will check`);
        this.name = "ReceiptTimeout";
    }
}

/** One thing checked before a real swap, and what was found. */
export interface PreflightCheck {
    name: string;
    ok: boolean;
    detail: string;
}

export interface ExecutorConfig {
    rpcUrl: string;
    privateKey: string;
    usdc: `0x${string}`;
    /** Hard ceiling on what this process may spend onchain, in USDC minor units. */
    spendCapUsdcMinor: bigint;
    mainnetEnabled: boolean;
    slippageBps: number;
    /** Where intents are written before they are sent. In memory by default, which is not enough on a
     * host that can replace the process; the deployment passes a shared one. */
    journal?: ExecutionJournal;
    /** Injectable so the ordering can be tested without a chain. */
    chain?: ChainAccess;
    /** Injectable so tests need not wait between the two reads that declare a swap dead. */
    sleep?: (ms: number) => Promise<void>;
    /**
     * How calldata is produced. The real one asks the aggregator.
     *
     * Injectable for the same reason as the chain: these tests are about what happens around the send,
     * and they should not depend on a third party's endpoint being up and agreeing with a fixture.
     */
    build?: typeof buildSwap;
}

export interface FilledOrder {
    symbol: string;
    asset: string;
    usdcIn: bigint;
    amountOut: bigint;
    transaction: Hash;
    gasUsed: bigint;
}

interface Approved { router: `0x${string}`; token?: `0x${string}`; symbol: string }
/** Where an order is, shared with the caller so a failure can say how far it got. */
interface Progress { step: SwapStep; approved: Approved | null }

export class ExecutorRefused extends Error {}

/** How far an order got before it stopped. Everything before "sent" means nothing reached the chain. */
export type SwapStep = "checks" | "route" | "approval" | "simulation" | "signing" | "sent";

const STEP_WORDS: Record<Exclude<SwapStep, "sent">, string> = {
    checks: "the pre-trade checks",
    route: "building the route",
    approval: "the approval",
    simulation: "the simulation",
    signing: "signing",
};

/**
 * An order that stopped before its swap was signed: nothing for it reached the chain except, perhaps,
 * an approval, which is withdrawn. Says which step it stopped at, because "it failed" is not something
 * anyone can act on, and on 28 Nov 2026 two proposals stopped part way with the reason shown once on the
 * desk and kept nowhere.
 */
export class SwapNotSent extends ExecutorRefused {
    constructor(readonly symbol: string, readonly step: Exclude<SwapStep, "sent">, readonly reason: string) {
        super(`${symbol} stopped at ${STEP_WORDS[step]}: ${reason}. Nothing was sent for it`);
        this.name = "SwapNotSent";
    }
}

export class SwapExecutor {
    private readonly account;
    private readonly publicClient;
    private readonly wallet;
    private readonly journal: ExecutionJournal;
    private readonly chain: ChainAccess;
    private readonly build: typeof buildSwap;
    /** The lease this call chain holds, if any. Per call chain, not per object: requests share an executor. */
    private readonly holding = new AsyncLocalStorage<string>();

    constructor(private readonly config: ExecutorConfig) {
        if (!config.mainnetEnabled) {
            throw new ExecutorRefused(
                "Real execution needs MAINNET_ENABLED=true. The tokenized stocks only exist on Base mainnet, " +
                "so this moves real money.",
            );
        }
        if (config.spendCapUsdcMinor <= 0n) {
            throw new ExecutorRefused("Real execution needs a positive spend cap.");
        }
        if (!/^0x[0-9a-fA-F]{64}$/.test(config.privateKey)) {
            throw new ExecutorRefused("Real execution needs a 32 byte hex private key. Use a throwaway wallet.");
        }
        this.account = privateKeyToAccount(config.privateKey as `0x${string}`);
        this.publicClient = createPublicClient({ chain: base, transport: http(config.rpcUrl) });
        this.wallet = createWalletClient({ account: this.account, chain: base, transport: http(config.rpcUrl) });
        this.journal = config.journal ?? new MemoryJournal();
        this.chain = config.chain ?? this.viemChain();
        this.build = config.build ?? buildSwap;
    }

    /** The real chain, through viem. */
    private viemChain(): ChainAccess {
        const account = this.account;
        const publicClient = this.publicClient;
        const wallet = this.wallet;
        const usdc = this.config.usdc;
        return {
            readUsdc: async (fn, args) => publicClient.readContract({
                address: usdc,
                abi: erc20Abi,
                functionName: fn,
                args: args as never,
            }) as Promise<bigint>,
            approve: async (spender, amount) => wallet.writeContract({
                address: usdc, abi: erc20Abi, functionName: "approve",
                args: [spender, amount], account, chain: base,
            }),
            simulate: async (tx, atBlock) => {
                // eth_call: a revert here is free and is read before paying. Pinned at or after the
                // approval it depends on, so a lagging node cannot answer from before it.
                await pinnedTo(atBlock, (blockNumber) => publicClient.call({
                    account, to: tx.to, data: tx.data, ...(blockNumber !== undefined && { blockNumber }),
                }));
            },
            sign: async (tx, atBlock) => {
                // The gas estimate is a simulation too, and would fail the same way on a lagging node, so
                // it is pinned like the simulation and handed over with a margin.
                const gas = atBlock === undefined ? undefined : await pinnedTo(atBlock, (blockNumber) =>
                    publicClient.estimateGas({ account, to: tx.to, data: tx.data, ...(blockNumber !== undefined && { blockNumber }) }));
                const request = await wallet.prepareTransactionRequest({
                    to: tx.to, data: tx.data, account, chain: base,
                    ...(gas !== undefined && { gas: (gas * 12n) / 10n }),
                });
                const raw = await wallet.signTransaction(request as never);
                return { hash: keccak256(raw), raw };
            },
            broadcast: async (raw) => publicClient.sendRawTransaction({ serializedTransaction: raw }),
            waitFor: async (hash, timeoutMs = FILL_WAIT_MS) => {
                try {
                    return toReceipt(await publicClient.waitForTransactionReceipt({ hash, timeout: timeoutMs }));
                } catch (e) {
                    if (e instanceof WaitForTransactionReceiptTimeoutError) throw new ReceiptTimeout(hash, timeoutMs);
                    throw e;
                }
            },
            confirmedNonce: async () => publicClient.getTransactionCount({ address: account.address, blockTag: "latest" }),
            nativeBalance: async () => publicClient.getBalance({ address: account.address }),
            tokenBalance: async (token) => publicClient.readContract({
                address: token, abi: erc20Abi, functionName: "balanceOf", args: [account.address],
            }) as Promise<bigint>,
            tokenAllowance: async (token, spender) => publicClient.readContract({
                address: token, abi: erc20Abi, functionName: "allowance", args: [account.address, spender],
            }) as Promise<bigint>,
            approveToken: async (token, spender, amount) => wallet.writeContract({
                address: token, abi: erc20Abi, functionName: "approve",
                args: [spender, amount], account, chain: base,
            }),
            chainId: async () => publicClient.getChainId(),
            receiptFor: async (hash) => {
                try {
                    return toReceipt(await publicClient.getTransactionReceipt({ hash }));
                } catch {
                    return null; // the chain has never seen it
                }
            },
        };
    }

    get address(): `0x${string}` {
        return this.account.address;
    }

    /**
     * What has been committed onchain and what the cap still allows.
     *
     * Read from the journal rather than a field, so every instance sees the same number. Anything not
     * known to have failed counts: a transaction whose outcome is unknown may well have spent the money.
     */
    async budget(): Promise<{ spent: bigint; remaining: bigint }> {
        const spent = await this.journal.committedUsdcMinor();
        return { spent, remaining: this.config.spendCapUsdcMinor - spent };
    }

    /** USDC the wallet actually holds. Checked before sending rather than discovered in a revert. */
    async balance(): Promise<bigint> {
        return this.chain.readUsdc("balanceOf", [this.account.address]);
    }

    private async allowance(router: `0x${string}`): Promise<bigint> {
        return this.chain.readUsdc("allowance", [this.account.address, router]);
    }

    /**
     * Approves exactly what this order needs, when the existing allowance is short.
     *
     * Never an unlimited approval: an agent holding an infinite allowance to a router is one router bug
     * away from an empty wallet, and the convenience is worth nothing when the amounts are this small.
     */
    private async ensureAllowance(router: `0x${string}`, amount: bigint): Promise<bigint | null> {
        // Exactly the amount, even when more is already approved: the swap then uses all of it and
        // nothing is left with the router afterwards. Reusing a larger allowance left the difference.
        const current = await this.allowance(router);
        if (current === amount) return null;

        const hash = await this.chain.approve(router, amount);
        const receipt = await this.chain.waitFor(hash, APPROVAL_WAIT_MS);
        if (receipt.status !== "success") throw new Error(`USDC approval failed in ${hash}`);
        return receipt.blockNumber ?? null;
    }

    /**
     * The same thing for the token being sold.
     *
     * A sale sends the stock token to the router and gets USDC back, so the allowance that matters is on
     * the token, not on USDC. Exactly what the order needs, never unlimited, for the same reason the
     * USDC approval is exact.
     */
    private async ensureTokenAllowance(
        token: `0x${string}`,
        router: `0x${string}`,
        amount: bigint,
        symbol: string,
    ): Promise<bigint | null> {
        const current = await this.chain.tokenAllowance(token, router);
        if (current === amount) return null;

        const hash = await this.chain.approveToken(token, router, amount);
        const receipt = await this.chain.waitFor(hash, APPROVAL_WAIT_MS);
        if (receipt.status !== "success") throw new Error(`${symbol} approval failed in ${hash}`);
        return receipt.blockNumber ?? null;
    }

    /**
     * What a swap delivered to this wallet: stock tokens on a buy, USDC on a sale.
     *
     * Read from the transaction's own transfers. The amount a route was built for is an estimate, and
     * anything inside the slippage tolerance can arrive instead of it; books holding the estimate claim
     * units the wallet does not have.
     *
     * A successful swap showing nothing received is not a fill of zero. The money has moved and the
     * result is unknown, so this throws and the record stays `sent`: still counted against the cap,
     * retried by `recover`, and reported there until someone looks.
     */
    private received(receipt: ChainReceipt, token: string, hash: Hash): bigint {
        const me = this.account.address.toLowerCase();
        const wanted = token.toLowerCase();
        let net = 0n;
        for (const t of receipt.transfers) {
            if (t.token.toLowerCase() !== wanted) continue;
            if (t.to.toLowerCase() === me) net += t.value;
            if (t.from.toLowerCase() === me) net -= t.value;
        }
        if (net <= 0n) {
            throw new Error(
                `swap ${hash} succeeded but its receipt shows nothing received by the wallet; ` +
                "it is left unresolved and nothing was booked",
            );
        }
        return net;
    }

    /**
     * Executes one order: encode, approve if needed, send, and wait for a successful receipt.
     *
     * Nothing is reported as filled until the receipt says success. A submitted hash is not a fill; a
     * reverted transaction that was treated as one would put a position in the book that does not exist.
     */
    /**
     * Runs `fn` as the only sender from this wallet, or returns `{ ok: false }` at once when another
     * request is sending. Everything a proposal sends goes through one of these, so the cap check and the
     * nonce each swap is signed with are never shared with a request running alongside it.
     */
    async exclusive<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
        const mine = this.holding.getStore();
        if (mine !== undefined) return { ok: true, value: await fn() };
        const holder = randomUUID();
        if (!(await this.journal.lease(holder, LEASE_MS))) return { ok: false };
        try {
            return { ok: true, value: await this.holding.run(holder, fn) };
        } finally {
            await this.journal.unlease(holder).catch((e: unknown) => {
                // it runs out on its own; the swap itself is unaffected
                log.warn("lease_not_released", "could not give the sending lease back", errorFields(e));
            });
        }
    }

    async fill(order: SwapOrder, quote: Quote, key: string): Promise<FilledOrder> {
        const holder = this.holding.getStore();
        if (holder === undefined) {
            const r = await this.exclusive(() => this.fill(order, quote, key));
            if (!r.ok) throw new ExecutorRefused(WALLET_BUSY);
            return r.value;
        }
        // Renewed per order, so a proposal of several swaps does not outlive its own lease.
        if (!(await this.journal.lease(holder, LEASE_MS))) throw new ExecutorRefused(WALLET_BUSY);

        const progress: Progress = { step: "checks", approved: null };
        try {
            return await this.attempt(order, quote, key, progress);
        } catch (e) {
            if (progress.step === "sent" || e instanceof SwapNotSent) throw e;
            const reason = e instanceof Error ? e.message : String(e);
            // Approved and then stopped: the approval would sit with the router until a later order used
            // it. Taken back now, while this request still holds the wallet.
            const withdrawn = progress.approved === null ? null : await this.withdraw(progress.approved);
            log.warn("swap_not_sent", `${order.symbol} stopped before signing at ${progress.step}`, {
                key,
                symbol: order.symbol,
                side: order.side ?? "buy",
                step: progress.step,
                usdcInMinor: order.usdcIn.toString(),
                approvalWithdrawn: withdrawn,
                ...errorFields(e),
            });
            throw new SwapNotSent(order.symbol, progress.step, reason);
        }
    }

    /** Takes back an approval an order no longer needs. Best effort: a failure is logged, not thrown. */
    private async withdraw(a: Approved): Promise<boolean> {
        try {
            // No "is there anything to withdraw" read first: on 28 Nov that read came from a node that
            // had not seen the approval, answered 0, and the approval was left. Setting zero is always safe.
            const hash = a.token === undefined
                ? await this.chain.approve(a.router, 0n)
                : await this.chain.approveToken(a.token, a.router, 0n);
            const receipt = await this.chain.waitFor(hash, APPROVAL_WAIT_MS);
            log.info("approval_withdrawn", "took back the approval of an order that was not sent", {
                symbol: a.symbol, transaction: hash, status: receipt.status,
            });
            return receipt.status === "success";
        } catch (e) {
            log.warn("approval_not_withdrawn", `${a.symbol}: the approval could not be taken back`, {
                symbol: a.symbol, ...errorFields(e),
            });
            return false;
        }
    }

    private async attempt(order: SwapOrder, quote: Quote, key: string, progress: Progress): Promise<FilledOrder> {
        const claimed = await this.journal.find(key);
        if (claimed !== null) {
            // This order has been here before. Whatever happened to it, the answer is in the journal or
            // on the chain, and the one thing that must not happen is a second swap for the same order.
            progress.step = "sent";
            return this.resume(claimed);
        }

        const selling = order.side === "sell";
        const unitsIn = order.unitsIn ?? 0n;

        if (selling) {
            // A sale does not spend from the cap, it returns USDC, so the cap is not consulted. What it
            // can run out of is the token itself.
            if (unitsIn <= 0n) throw new ExecutorRefused(`sale of ${order.symbol} has no units to send`);
            const units = await this.chain.tokenBalance(order.asset as `0x${string}`);
            if (units < unitsIn) {
                throw new ExecutorRefused(
                    `wallet holds ${units} units of ${order.symbol}, needs ${unitsIn} to sell`,
                );
            }
        } else {
            const { remaining } = await this.budget();
            if (order.usdcIn > remaining) {
                throw new ExecutorRefused(
                    `order of ${order.usdcIn} would pass the spend cap; ${remaining} of the cap is left`,
                );
            }

            const held = await this.balance();
            if (held < order.usdcIn) {
                throw new ExecutorRefused(`wallet holds ${held} USDC, needs ${order.usdcIn} for ${order.symbol}`);
            }
        }

        // Claimed before anything is built, so two callers racing on the same order cannot both proceed.
        const reserved = await this.journal.reserve({
            key, symbol: order.symbol, asset: order.asset, usdcInMinor: order.usdcIn,
            ...(selling && { side: "sell" as const, unitsInMinor: unitsIn }),
        });
        if (reserved.status !== "pending") {
            progress.step = "sent";
            return this.resume(reserved);
        }

        try {
            progress.step = "route";
            const floor = minOut(quote.amountOut, order.maxSlippageBps);
            const built = await this.build({
                quote,
                sender: this.account.address,
                recipient: this.account.address,
                slippageBps: order.maxSlippageBps,
                minOut: floor,
            });

            progress.step = "approval";
            // Marked before the transaction, so an approval that lands while its wait times out is still
            // taken back.
            progress.approved = {
                router: built.router, symbol: order.symbol,
                ...(selling && { token: order.asset as `0x${string}` }),
            };
            const approvedAt = selling
                ? await this.ensureTokenAllowance(order.asset as `0x${string}`, built.router, built.amountIn, order.symbol)
                : await this.ensureAllowance(built.router, built.amountIn);
            const atBlock = approvedAt ?? undefined;

            // Free, and read before anything is paid for. A swap that would revert is a swap not sent.
            progress.step = "simulation";
            await this.chain.simulate({ to: built.router, data: built.data }, atBlock);

            // Signed, recorded, then broadcast. In that order, so a crash can never leave a transaction
            // on the chain that nothing here knows the hash of.
            progress.step = "signing";
            const signed = await this.chain.sign({ to: built.router, data: built.data }, atBlock);
            await this.journal.recordSigned(key, signed.hash, signed.raw);
            progress.step = "sent";
            await this.chain.broadcast(signed.raw);

            const receipt = await this.chain.waitFor(signed.hash, FILL_WAIT_MS);
            if (receipt.status !== "success") {
                await this.journal.settle(key, { status: "failed", detail: `reverted in ${signed.hash}` });
                throw new Error(`swap for ${order.symbol} reverted in ${signed.hash}; nothing was filled`);
            }
            const amountOut = this.received(receipt, selling ? this.config.usdc : order.asset, signed.hash);
            await this.journal.settle(key, {
                status: "filled", amountOutMinor: amountOut, gasUsed: receipt.gasUsed,
            });

            return {
                symbol: order.symbol,
                asset: order.asset,
                usdcIn: order.usdcIn,
                amountOut,
                transaction: signed.hash,
                gasUsed: receipt.gasUsed,
            };
        } catch (e) {
            // Only a claim that never became a signature is released. Once a transaction is signed its
            // hash is on record and its outcome belongs to the chain, not to this function.
            const current = await this.journal.find(key);
            if (current?.status === "pending") await this.journal.release(key);
            throw e;
        }
    }

    /**
     * Picks up an order that has been attempted before.
     *
     * The journal says what was decided; the chain says what became of it. A transaction that was signed
     * but never reached the chain is rebroadcast rather than rebuilt, because rebuilding it would be a
     * different transaction and could spend the money twice.
     */
    private async resume(record: ExecutionRecord, waitMs = FILL_WAIT_MS): Promise<FilledOrder> {
        if (record.status === "filled") {
            if (record.txHash === undefined || record.amountOutMinor === undefined) {
                throw new Error(`execution ${record.key} is recorded as filled but is missing its result`);
            }
            return {
                symbol: record.symbol,
                asset: record.asset,
                usdcIn: record.usdcInMinor,
                amountOut: record.amountOutMinor,
                transaction: record.txHash as Hash,
                gasUsed: record.gasUsed ?? 0n,
            };
        }
        if (record.status === "failed") {
            throw new ExecutorRefused(
                `execution ${record.key} already failed (${record.detail ?? "no detail"}); ` +
                "propose again rather than retrying the same order",
            );
        }
        if (record.status === "pending") {
            throw new ExecutorRefused(
                `execution ${record.key} is already under way in this or another instance`,
            );
        }

        // sent: the hash is known, so the chain is the authority
        const hash = record.txHash as Hash | undefined;
        if (hash === undefined) throw new Error(`execution ${record.key} is marked sent with no hash`);

        let receipt = await this.chain.receiptFor(hash);
        if (receipt === null && await this.neverMines(record, hash)) {
            // Nothing of it reached the chain, so nothing was spent: the cap gets its share back and the
            // order may be proposed again. Left unresolved, it would block the desk for good.
            const detail = `${hash} can never confirm: its nonce was used by another transaction`;
            await this.journal.settle(record.key, { status: "failed", detail });
            throw new ExecutorRefused(`swap for ${record.symbol} was never sent: ${detail}; nothing was filled`);
        }
        if (receipt === null && record.rawTx !== undefined) {
            // signed, recorded, and the broadcast never landed. The same bytes, so the same transaction.
            await this.chain.broadcast(record.rawTx as `0x${string}`);
            receipt = await this.chain.waitFor(hash, waitMs);
        } else if (receipt === null) {
            receipt = await this.chain.waitFor(hash, waitMs);
        }

        if (receipt.status !== "success") {
            await this.journal.settle(record.key, { status: "failed", detail: `reverted in ${hash}` });
            throw new Error(`swap for ${record.symbol} reverted in ${hash}; nothing was filled`);
        }
        const amountOut = this.received(
            receipt, record.side === "sell" ? this.config.usdc : record.asset, hash,
        );
        await this.journal.settle(record.key, {
            status: "filled", amountOutMinor: amountOut, gasUsed: receipt.gasUsed,
        });
        return {
            symbol: record.symbol,
            asset: record.asset,
            usdcIn: record.usdcInMinor,
            amountOut,
            transaction: hash,
            gasUsed: receipt.gasUsed,
        };
    }

    /**
     * True only when the chain proves this transaction can never confirm.
     *
     * A wallet's transactions confirm in nonce order, one per nonce. Once the chain has confirmed more
     * transactions than this one's nonce, that nonce went to some other transaction, and a hash with no
     * receipt by then never will have one. The receipt is read twice, either side of the nonce and a
     * pause, because a load-balanced RPC can answer the count from a node that has the block and the
     * receipt from one that does not yet; declaring a filled swap dead would book money that moved as
     * money that did not.
     */
    private async neverMines(record: ExecutionRecord, hash: Hash): Promise<boolean> {
        if (record.rawTx === undefined || this.chain.confirmedNonce === undefined) return false;
        let nonce: number | undefined;
        try {
            nonce = parseTransaction(record.rawTx as `0x${string}`).nonce;
        } catch {
            return false;
        }
        if (nonce === undefined) return false;
        if ((await this.chain.confirmedNonce()) <= nonce) return false;
        await (this.config.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(DEAD_RECHECK_MS);
        return (await this.chain.receiptFor(hash)) === null;
    }

    /** What the journal knows: swaps that filled, and swaps signed with no outcome yet. */
    async records(): Promise<{ filled: ExecutionRecord[]; unresolved: ExecutionRecord[] }> {
        return { filled: await this.journal.filled(), unresolved: await this.journal.unresolved() };
    }

    /**
     * What the books say the wallet holds, against what it actually holds.
     *
     * The internal reconciliation proves the books agree with themselves, which is not the same as
     * being true. This is the check that can catch a lie, and it is only meaningful once real swaps
     * have happened: it compares the units the journal recorded receiving against the chain's own
     * answer, with no price or quote involved anywhere.
     */
    async positions(): Promise<PositionReconciliation> {
        const byAsset = new Map<string, { symbol: string; units: bigint }>();
        for (const record of await this.journal.filled()) {
            const key = record.asset.toLowerCase();
            const seen = byAsset.get(key);
            // A buy received units; a sale sent them. `amountOutMinor` on a sale is USDC, not tokens, so
            // adding it would both inflate the position and lose the disposal, and the books would then
            // report themselves short of tokens they had correctly sold.
            const units = record.side === "sell" ? -(record.unitsInMinor ?? 0n) : (record.amountOutMinor ?? 0n);
            if (seen === undefined) byAsset.set(key, { symbol: record.symbol, units });
            else seen.units += units;
        }

        const held = new Map<string, bigint>();
        for (const asset of byAsset.keys()) {
            held.set(asset, await this.chain.tokenBalance(asset as `0x${string}`));
        }

        return comparePositions(
            [...byAsset].map(([asset, v]) => ({ asset, symbol: v.symbol, units: v.units })),
            held,
        );
    }

    /**
     * Everything `fill` would do, stopping before the broadcast.
     *
     * The point of this is that it is not a separate implementation: it builds the same calldata through
     * the same code and asks the chain the same question, so what it reports is what would happen, not
     * an argument that it ought to work. Nothing is signed and nothing is sent.
     */
    async preflight(order: SwapOrder, quote: Quote): Promise<{ ok: boolean; checks: PreflightCheck[] }> {
        const checks: PreflightCheck[] = [];
        const add = (name: string, ok: boolean, detail: string): void => void checks.push({ name, ok, detail });

        try {
            const id = await this.chain.chainId();
            const right = id === base.id;
            add("network", right, right ? `Base mainnet (${id})` : `chain ${id}, expected ${base.id}`);
            // nothing below means anything against the wrong chain: not the balances, not the calldata
            if (!right) return { ok: false, checks };
        } catch (e) {
            add("network", false, `the RPC did not answer: ${e instanceof Error ? e.message : String(e)}`);
            return { ok: false, checks };
        }

        const { spent, remaining } = await this.budget();
        add(
            "spend cap",
            order.usdcIn <= remaining,
            `${formatUsdcMinor(remaining)} USDC of the cap left, this order needs ${formatUsdcMinor(order.usdcIn)} ` +
            `(${formatUsdcMinor(spent)} already committed)`,
        );

        const held = await this.balance();
        add("USDC", held >= order.usdcIn, `wallet holds ${formatUsdcMinor(held)} USDC`);

        const gas = await this.chain.nativeBalance();
        add("gas", gas > 0n, gas > 0n ? `${gas} wei of ETH for gas` : "no ETH for gas, so nothing can be sent");

        let built;
        try {
            built = await this.build({
                quote,
                sender: this.account.address,
                recipient: this.account.address,
                slippageBps: order.maxSlippageBps,
                minOut: minOut(quote.amountOut, order.maxSlippageBps),
            });
            add(
                "calldata",
                true,
                `router ${built.router}, spends ${formatUsdcMinor(built.amountIn)} USDC, ` +
                `expects ${built.amountOut} units, reverts below ${built.minOut}`,
            );
        } catch (e) {
            add("calldata", false, e instanceof Error ? e.message : String(e));
            return { ok: false, checks };
        }

        const allowance = await this.allowance(built.router);
        add(
            "allowance",
            true,
            allowance >= built.amountIn
                ? `${formatUsdcMinor(allowance)} USDC already approved to the router`
                : `${formatUsdcMinor(allowance)} USDC approved; a real run would approve exactly ` +
                  `${formatUsdcMinor(built.amountIn)} first`,
        );

        if (allowance >= built.amountIn) {
            try {
                await this.chain.simulate({ to: built.router, data: built.data });
                add("simulation", true, "the swap would succeed against the chain as it stands");
            } catch (e) {
                add("simulation", false, `the swap would revert: ${e instanceof Error ? e.message : String(e)}`);
            }
        } else {
            // simulating a transfer the router is not yet allowed to make would fail for the wrong reason
            add("simulation", true, "not simulated: the router needs its approval first, which a real run does");
        }

        return { ok: checks.every((c) => c.ok), checks };
    }

    /**
     * Resolves every transaction whose outcome is unknown, against the chain.
     *
     * Called at start-up. Until this has run, the agent's books may be missing a swap that really
     * happened, and the spend cap counts those as spent, which is the safe direction.
     */
    async recover(): Promise<{ key: string; outcome: "filled" | "failed" | "unknown" }[]> {
        const out: { key: string; outcome: "filled" | "failed" | "unknown" }[] = [];
        for (const record of await this.journal.unresolved()) {
            try {
                await this.resume(record, RECOVERY_WAIT_MS);
                out.push({ key: record.key, outcome: "filled" });
            } catch (e) {
                const current = await this.journal.find(record.key);
                out.push({
                    key: record.key,
                    outcome: current?.status === "failed" ? "failed" : "unknown",
                });
                if (current?.status !== "failed") {
                    log.error("execution_unresolved", `execution ${record.key} is still unresolved`, {
                        key: record.key,
                        symbol: record.symbol,
                        transaction: record.txHash,
                        ...errorFields(e),
                    });
                }
            }
        }
        return out;
    }
}

/**
 * Builds an executor, or explains why there will not be one.
 *
 * Returning the reason rather than throwing lets the server start and say plainly that fills are
 * simulated, which is the normal state until mainnet is deliberately turned on.
 */
export function openExecutor(
    config: Partial<ExecutorConfig> & { mainnetEnabled: boolean },
): { executor: SwapExecutor } | { executor: null; why: string } {
    try {
        if (config.rpcUrl === undefined || config.rpcUrl === "") {
            return { executor: null, why: "no BASE_RPC_URL is set" };
        }
        if (config.privateKey === undefined || config.privateKey === "") {
            return { executor: null, why: "no execution key is set" };
        }
        return {
            executor: new SwapExecutor({
                rpcUrl: config.rpcUrl,
                privateKey: config.privateKey,
                usdc: config.usdc ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
                spendCapUsdcMinor: config.spendCapUsdcMinor ?? 0n,
                mainnetEnabled: config.mainnetEnabled,
                slippageBps: config.slippageBps ?? 100,
                ...(config.journal !== undefined && { journal: config.journal }),
                ...(config.chain !== undefined && { chain: config.chain }),
                ...(config.build !== undefined && { build: config.build }),
            }),
        };
    } catch (e) {
        return { executor: null, why: e instanceof Error ? e.message : String(e) };
    }
}
