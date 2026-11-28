import { describe, it, expect } from "vitest";
import { parseUsdc as u } from "@surplus/core";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256 } from "viem";
import {
    SwapExecutor, ExecutorRefused, SwapNotSent, pinnedTo, openExecutor, ReceiptTimeout, RECOVERY_WAIT_MS, WALLET_BUSY, type ChainAccess,
} from "../src/executor";
import { MemoryJournal } from "../src/journal";

const KEY = "0x" + "77".repeat(32);
const RPC = "https://mainnet.base.org";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

const config = (over: Partial<Parameters<typeof openExecutor>[0]> = {}) => ({
    rpcUrl: RPC,
    privateKey: KEY,
    usdc: USDC,
    spendCapUsdcMinor: u("20.00"),
    mainnetEnabled: true,
    slippageBps: 100,
    ...over,
});

describe("the executor refuses before it can lose money", () => {
    it("will not exist without mainnet explicitly enabled", () => {
        expect(() => new SwapExecutor(config({ mainnetEnabled: false }) as never))
            .toThrow(/MAINNET_ENABLED/);
    });

    it("will not exist without a spend cap", () => {
        expect(() => new SwapExecutor(config({ spendCapUsdcMinor: 0n }) as never))
            .toThrow(/positive spend cap/);
        expect(() => new SwapExecutor(config({ spendCapUsdcMinor: -1n }) as never))
            .toThrow(/positive spend cap/);
    });

    it("will not exist without a usable key", () => {
        expect(() => new SwapExecutor(config({ privateKey: "nope" }) as never))
            .toThrow(/32 byte hex private key/);
    });

    it("starts with its whole cap unspent", async () => {
        const ex = new SwapExecutor(config() as never);
        expect(await ex.budget()).toEqual({ spent: 0n, remaining: u("20.00") });
        expect(ex.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    });
});

describe("openExecutor explains itself rather than throwing", () => {
    it("declines quietly when mainnet is off, so the server can still start", () => {
        const r = openExecutor(config({ mainnetEnabled: false }));
        expect(r.executor).toBe(null);
        if (r.executor === null) expect(r.why).toMatch(/MAINNET_ENABLED/);
    });

    it("declines when there is no rpc or no key", () => {
        expect(openExecutor(config({ rpcUrl: "" })).executor).toBe(null);
        expect(openExecutor(config({ privateKey: "" })).executor).toBe(null);
    });

    it("opens when everything it needs is present and authorized", () => {
        const r = openExecutor(config());
        expect(r.executor).not.toBe(null);
    });

    it("declines when the cap is missing, rather than defaulting to one", () => {
        // a default cap would be a number nobody chose standing between the agent and real money
        const { spendCapUsdcMinor: _drop, ...rest } = config();
        const r = openExecutor(rest);
        expect(r.executor).toBe(null);
        if (r.executor === null) expect(r.why).toMatch(/spend cap/);
    });
});

describe("sending a swap without losing track of it", () => {
    const ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5" as const;
    const HASH = ("0x" + "ab".repeat(32)) as `0x${string}`;
    const RAW = ("0x" + "cd".repeat(60)) as `0x${string}`;

    const order = {
        symbol: "NVDAc",
        asset: "0x" + "11".repeat(20),
        usdcIn: u("1.00"),
        maxSlippageBps: 100,
    } as unknown as Parameters<SwapExecutor["fill"]>[0];

    const quote = {
        amountOut: 1_000_000n,
        router: ROUTER,
        data: ("0x" + "ee".repeat(20)) as `0x${string}`,
        amountIn: u("1.00"),
    } as unknown as Parameters<SwapExecutor["fill"]>[1];

    const ME = privateKeyToAccount(KEY as `0x${string}`).address;
    const ELSEWHERE = ("0x" + "99".repeat(20)) as `0x${string}`;

    const transfer = (token: string, to: string, value: bigint, from: string = ELSEWHERE) => ({
        token: token as `0x${string}`,
        from: from as `0x${string}`,
        to: to as `0x${string}`,
        value,
    });

    /** A successful receipt in which the wallet received `units` of the ordered token. */
    const receipt = (units = 1_000_000n, gasUsed = 21_000n) => ({
        status: "success" as const,
        gasUsed,
        transfers: [transfer(order.asset, ME, units)],
    });

    /** A chain that records what it was asked to do, and can be told to fail at a chosen step. */
    function fakeChain(over: Partial<ChainAccess> & { failAt?: "simulate" | "broadcast" } = {}) {
        const calls: string[] = [];
        const base: ChainAccess = {
            readUsdc: async (fn) => {
                calls.push(`read:${fn}`);
                // the allowance is exactly what the built route spends, so no approval is sent by default
                return fn === "balanceOf" ? u("100.00") : u("1.00");
            },
            approve: async () => { calls.push("approve"); return HASH; },
            simulate: async () => {
                calls.push("simulate");
                if (over.failAt === "simulate") throw new Error("execution reverted: INSUFFICIENT_OUTPUT_AMOUNT");
            },
            sign: async () => { calls.push("sign"); return { hash: HASH, raw: RAW }; },
            broadcast: async () => {
                calls.push("broadcast");
                if (over.failAt === "broadcast") throw new Error("connection lost");
                return HASH;
            },
            waitFor: async () => { calls.push("waitFor"); return receipt(); },
            receiptFor: async () => { calls.push("receiptFor"); return null; },
            nativeBalance: async () => 10_000_000_000_000n,
            chainId: async () => 8453,
            tokenBalance: async () => 0n,
            tokenAllowance: async () => { calls.push("tokenAllowance"); return 0n; },
            approveToken: async () => { calls.push("approveToken"); return HASH; },
        };
        return { chain: { ...base, ...over }, calls };
    }

    /** Calldata, without asking the aggregator: these tests are about what happens around the send. */
    const build = async () => ({
        router: ROUTER as `0x${string}`,
        data: ("0x" + "ee".repeat(20)) as `0x${string}`,
        amountIn: u("1.00"),
        amountOut: 1_000_000n,
        minOut: 990_000n,
        gas: null,
    });

    const executorWith = (chain: ChainAccess, journal: MemoryJournal) =>
        new SwapExecutor(config({ chain, journal, build }) as never);

    it("simulates, signs, records and only then broadcasts", async () => {
        // the ordering is the whole point: a hash that reaches the chain before it reaches the journal
        // is money moving with nothing remembering
        const journal = new MemoryJournal();
        const { chain, calls } = fakeChain();
        const filled = await executorWith(chain, journal).fill(order, quote, "p1:0");

        expect(calls.filter((c) => c === "sign" || c === "broadcast" || c === "simulate"))
            .toEqual(["simulate", "sign", "broadcast"]);
        expect(filled.transaction).toBe(HASH);
        const record = await journal.find("p1:0");
        expect(record?.status).toBe("filled");
        expect(record?.txHash).toBe(HASH);
    });

    it("records the signed transaction before the broadcast, so a lost broadcast is recoverable", async () => {
        const journal = new MemoryJournal();
        const failing = fakeChain({ failAt: "broadcast" });
        await expect(executorWith(failing.chain, journal).fill(order, quote, "p1:0")).rejects.toThrow(/connection lost/);

        // the intent survived with its hash, and the claim was not released: the transaction is signed
        const stranded = await journal.find("p1:0");
        expect(stranded?.status).toBe("sent");
        expect(stranded?.txHash).toBe(HASH);
        expect(stranded?.rawTx).toBe(RAW);

        // a later attempt rebroadcasts the same bytes rather than signing a second transaction
        const recovering = fakeChain({ receiptFor: async () => null });
        const again = await executorWith(recovering.chain, journal).fill(order, quote, "p1:0");
        expect(recovering.calls).not.toContain("sign");
        expect(recovering.calls).toContain("broadcast");
        expect(again.transaction).toBe(HASH);
        expect((await journal.find("p1:0"))?.status).toBe("filled");
    });

    it("asks the chain rather than resending when the transaction is already there", async () => {
        const journal = new MemoryJournal();
        await journal.reserve({ key: "p1:0", symbol: "NVDAc", asset: order.asset, usdcInMinor: u("1.00") });
        await journal.recordSigned("p1:0", HASH, RAW);

        const { chain, calls } = fakeChain({
            receiptFor: async () => receipt(1_000_000n, 42_000n),
        });
        const filled = await executorWith(chain, journal).fill(order, quote, "p1:0");
        expect(calls).not.toContain("broadcast");
        expect(calls).not.toContain("sign");
        expect(filled.gasUsed).toBe(42_000n);
    });

    it("books the units the wallet received, not the units the route expected", async () => {
        // the route expects 1,000,000; slippage inside the tolerance delivers less
        const journal = new MemoryJournal();
        const { chain } = fakeChain({ waitFor: async () => receipt(995_000n) });
        const filled = await executorWith(chain, journal).fill(order, quote, "p1:0");

        expect(filled.amountOut).toBe(995_000n);
        expect((await journal.find("p1:0"))?.amountOutMinor).toBe(995_000n);
    });

    it("counts only the bought token arriving at this wallet, net of anything leaving it", async () => {
        const journal = new MemoryJournal();
        const { chain } = fakeChain({
            waitFor: async () => ({
                status: "success" as const,
                gasUsed: 21_000n,
                transfers: [
                    // addresses differ in case between a receipt and the configuration
                    transfer(order.asset.toUpperCase().replace("0X", "0x"), ME.toLowerCase(), 700_000n),
                    transfer(order.asset, ME, 300_000n),
                    transfer(order.asset, ELSEWHERE, 4_000n, ME),
                    transfer(order.asset, ELSEWHERE, 50_000n), // another pool's hop
                    transfer(USDC, ME, 123n), // another token
                ],
            }),
        });
        const filled = await executorWith(chain, journal).fill(order, quote, "p1:0");
        expect(filled.amountOut).toBe(996_000n);
    });

    it("books the USDC a sale returned", async () => {
        const journal = new MemoryJournal();
        const sale = { ...order, side: "sell", unitsIn: 500n } as typeof order;
        const { chain } = fakeChain({
            tokenBalance: async () => 500n,
            waitFor: async () => ({
                status: "success" as const,
                gasUsed: 21_000n,
                transfers: [transfer(order.asset, ELSEWHERE, 500n, ME), transfer(USDC, ME, 970_000n)],
            }),
        });
        const filled = await executorWith(chain, journal).fill(sale, quote, "p1:0");
        expect(filled.amountOut).toBe(970_000n);
        expect((await journal.find("p1:0"))?.amountOutMinor).toBe(970_000n);
    });

    it("reads what a recovered swap delivered from its receipt", async () => {
        // signed and broadcast, then the process died: nothing recorded what came back
        const journal = new MemoryJournal();
        await journal.reserve({ key: "p1:0", symbol: "NVDAc", asset: order.asset, usdcInMinor: u("1.00") });
        await journal.recordSigned("p1:0", HASH, RAW);

        const { chain } = fakeChain({ receiptFor: async () => receipt(993_000n) });
        const filled = await executorWith(chain, journal).fill(order, quote, "p1:0");
        expect(filled.amountOut).toBe(993_000n);
        expect((await journal.find("p1:0"))?.amountOutMinor).toBe(993_000n);
    });

    it("leaves a swap unresolved rather than booking nothing as a fill", async () => {
        // success, yet no transfer to this wallet can be read: the money moved and the result is unknown
        const journal = new MemoryJournal();
        const blind = { status: "success" as const, gasUsed: 21_000n, transfers: [] };
        const { chain } = fakeChain({ waitFor: async () => blind, receiptFor: async () => blind });
        const ex = executorWith(chain, journal);

        await expect(ex.fill(order, quote, "p1:0")).rejects.toThrow(/shows nothing received/);
        expect((await journal.find("p1:0"))?.status).toBe("sent");
        expect(await journal.committedUsdcMinor()).toBe(u("1.00"));
        expect(await ex.recover()).toEqual([{ key: "p1:0", outcome: "unknown" }]);
    });

    it("never sends twice for the same order", async () => {
        const journal = new MemoryJournal();
        const first = fakeChain();
        await executorWith(first.chain, journal).fill(order, quote, "p1:0");

        const second = fakeChain();
        await executorWith(second.chain, journal).fill(order, quote, "p1:0");
        expect(second.calls).not.toContain("sign");
        expect(second.calls).not.toContain("broadcast");
    });

    it("sends nothing when the simulation says it would revert", async () => {
        const journal = new MemoryJournal();
        const { chain, calls } = fakeChain({ failAt: "simulate" });
        await expect(executorWith(chain, journal).fill(order, quote, "p1:0"))
            .rejects.toThrow(/INSUFFICIENT_OUTPUT_AMOUNT/);
        expect(calls).not.toContain("sign");
        // the claim is released, so a refusal before signing does not eat the spend cap
        expect(await journal.find("p1:0")).toBe(null);
        expect(await journal.committedUsdcMinor()).toBe(0n);
    });

    it("refuses to retry an order the chain already rejected", async () => {
        const journal = new MemoryJournal();
        const reverting = fakeChain({ waitFor: async () => ({ status: "reverted", gasUsed: 21_000n, transfers: [] }) });
        await expect(executorWith(reverting.chain, journal).fill(order, quote, "p1:0")).rejects.toThrow(/reverted/);
        expect((await journal.find("p1:0"))?.status).toBe("failed");

        const retry = fakeChain();
        await expect(executorWith(retry.chain, journal).fill(order, quote, "p1:0"))
            .rejects.toThrow(/already failed/);
        expect(retry.calls).not.toContain("sign");
    });

    it("counts the cap from the journal, so it is one cap across instances", async () => {
        const journal = new MemoryJournal();
        const { chain } = fakeChain();
        // another instance already committed most of the cap
        await journal.reserve({ key: "other:0", symbol: "AAPLc", asset: order.asset, usdcInMinor: u("19.50") });

        const ex = executorWith(chain, journal);
        expect((await ex.budget()).remaining).toBe(u("0.50"));
        await expect(ex.fill(order, quote, "p1:0")).rejects.toThrow(/spend cap/);
    });

    it("checks everything a real swap needs, and sends nothing", async () => {
        // not a separate implementation: the same calldata through the same code, asking the chain the
        // same question, so what it reports is what would happen
        const journal = new MemoryJournal();
        const { chain, calls } = fakeChain();
        const result = await executorWith(chain, journal).preflight(order, quote);

        expect(result.ok).toBe(true);
        expect(result.checks.map((c) => c.name))
            .toEqual(["network", "spend cap", "USDC", "gas", "calldata", "allowance", "simulation"]);
        expect(calls).not.toContain("sign");
        expect(calls).not.toContain("broadcast");
        expect(await journal.find("p1:0")).toBe(null); // nothing claimed, nothing committed
    });

    it("says which check failed rather than that it is not ready", async () => {
        const journal = new MemoryJournal();
        const poor = fakeChain({
            readUsdc: async (fn) => (fn === "balanceOf" ? u("0.10") : u("1000.00")),
            nativeBalance: async () => 0n,
        });
        const result = await executorWith(poor.chain, journal).preflight(order, quote);

        expect(result.ok).toBe(false);
        const failed = result.checks.filter((c) => !c.ok).map((c) => c.name);
        expect(failed).toContain("USDC");
        expect(failed).toContain("gas");
        expect(result.checks.find((c) => c.name === "gas")?.detail).toMatch(/no ETH/);
    });

    it("refuses to proceed when the RPC is pointed at the wrong chain", async () => {
        const journal = new MemoryJournal();
        const wrong = fakeChain({ chainId: async () => 1 });
        const result = await executorWith(wrong.chain, journal).preflight(order, quote);
        expect(result.ok).toBe(false);
        expect(result.checks[0]!.detail).toMatch(/chain 1, expected 8453/);
        expect(result.checks.length).toBe(1); // nothing else is worth checking
    });

    it("compares what it recorded buying against what the wallet holds", async () => {
        // the internal checks prove the books agree with themselves; this is the one that can catch a
        // fill booked without happening, or tokens that left without an entry
        const journal = new MemoryJournal();
        await journal.reserve({ key: "p1:0", symbol: "NVDAc", asset: order.asset, usdcInMinor: u("1.00") });
        await journal.recordSigned("p1:0", HASH, RAW);
        await journal.settle("p1:0", { status: "filled", amountOutMinor: 1_000n, gasUsed: 21_000n });

        const matching = fakeChain({ tokenBalance: async () => 1_000n });
        const good = await executorWith(matching.chain, journal).positions();
        expect(good.ok).toBe(true);
        expect(good.positions[0]).toMatchObject({ symbol: "NVDAc", bookedUnits: 1_000n, heldUnits: 1_000n });

        const thin = fakeChain({ tokenBalance: async () => 400n });
        const bad = await executorWith(thin.chain, journal).positions();
        expect(bad.ok).toBe(false);
        expect(bad.issues[0]).toMatch(/short by 600/);
    });

    it("adds up several fills of the same token", async () => {
        const journal = new MemoryJournal();
        for (const [i, units] of [300n, 700n].entries()) {
            const key = `p1:${i}`;
            await journal.reserve({ key, symbol: "NVDAc", asset: order.asset, usdcInMinor: u("0.50") });
            await journal.recordSigned(key, HASH, RAW);
            await journal.settle(key, { status: "filled", amountOutMinor: units });
        }
        // a failed one must not count towards what the wallet should hold
        await journal.reserve({ key: "p1:2", symbol: "NVDAc", asset: order.asset, usdcInMinor: u("0.50") });
        await journal.recordSigned("p1:2", HASH, RAW);
        await journal.settle("p1:2", { status: "failed", detail: "reverted" });

        const { chain } = fakeChain({ tokenBalance: async () => 1_000n });
        const r = await executorWith(chain, journal).positions();
        expect(r.ok).toBe(true);
        expect(r.positions.length).toBe(1);
        expect(r.positions[0]!.bookedUnits).toBe(1_000n);
    });

    it("resolves what it left behind when it starts again", async () => {
        const journal = new MemoryJournal();
        await journal.reserve({ key: "p1:0", symbol: "NVDAc", asset: order.asset, usdcInMinor: u("1.00") });
        await journal.recordSigned("p1:0", HASH, RAW);

        const { chain } = fakeChain({ receiptFor: async () => receipt(1_000_000n, 30_000n) });
        const resolved = await executorWith(chain, journal).recover();
        expect(resolved).toEqual([{ key: "p1:0", outcome: "filled" }]);
        expect((await journal.find("p1:0"))?.status).toBe("filled");
    });

    describe("a swap that may never confirm", () => {
        /** A real signed transaction, so the executor can read its nonce. */
        const signedAt = async (nonce: number) => {
            const raw = await privateKeyToAccount(KEY as `0x${string}`).signTransaction({
                chainId: 8453, type: "eip1559", nonce, to: ROUTER, data: "0xee",
                gas: 300_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000_000n,
            });
            return { raw, hash: keccak256(raw) };
        };
        const stranded = async (nonce: number) => {
            const journal = new MemoryJournal();
            const { raw, hash } = await signedAt(nonce);
            await journal.reserve({ key: "p1:0", symbol: "NVDAc", asset: order.asset, usdcInMinor: u("1.00") });
            await journal.recordSigned("p1:0", hash, raw);
            return { journal, hash };
        };
        const executorOn = (chain: ChainAccess, journal: MemoryJournal) =>
            new SwapExecutor(config({ chain, journal, build, sleep: async () => {} } as never) as never);

        it("marks it failed once its nonce went to another transaction, without broadcasting", async () => {
            // Left unresolved it would block every proposal for good, and a cold start would wait on it.
            const { journal } = await stranded(5);
            const { chain, calls } = fakeChain({ receiptFor: async () => null, confirmedNonce: async () => 6 });
            const ex = executorOn(chain, journal);
            expect((await ex.budget()).spent).toBe(u("1.00"));

            expect(await ex.recover()).toEqual([{ key: "p1:0", outcome: "failed" }]);
            expect(calls).not.toContain("broadcast");
            const record = await journal.find("p1:0");
            expect(record?.status).toBe("failed");
            expect(record?.detail).toMatch(/nonce was used by another transaction/);
            // nothing was spent, so the cap has it back
            expect((await ex.budget()).spent).toBe(0n);
        });

        it("does not declare it dead while its nonce is still free", async () => {
            const { journal } = await stranded(6);
            const waits: (number | undefined)[] = [];
            const { chain, calls } = fakeChain({
                receiptFor: async () => null,
                confirmedNonce: async () => 6,
                waitFor: async (hash, timeoutMs) => { waits.push(timeoutMs); throw new ReceiptTimeout(hash, timeoutMs ?? 0); },
            });
            expect(await executorOn(chain, journal).recover()).toEqual([{ key: "p1:0", outcome: "unknown" }]);
            // rebroadcast, then waited only as long as a cold start can afford
            expect(calls).toContain("broadcast");
            expect(waits).toEqual([RECOVERY_WAIT_MS]);
            expect((await journal.find("p1:0"))?.status).toBe("sent");
        });

        it("trusts a receipt that appears on the second read over the nonce", async () => {
            // the count came from a node with the block, the first receipt read from one without it
            const { journal } = await stranded(5);
            let reads = 0;
            const { chain } = fakeChain({
                receiptFor: async () => (++reads === 1 ? null : receipt(1_000_000n)),
                confirmedNonce: async () => 6,
            });
            expect(await executorOn(chain, journal).recover()).toEqual([{ key: "p1:0", outcome: "filled" }]);
            expect((await journal.find("p1:0"))?.status).toBe("filled");
        });
    });

    describe("one sender at a time", () => {
        it("refuses a second swap while another is being sent, so the cap and the nonce are never shared", async () => {
            // cap 1.50, two orders of 1.00: checked side by side, both would pass the cap before either
            // claimed its share, and both would be signed with the same nonce
            const journal = new MemoryJournal();
            let land!: () => void;
            const landed = new Promise<void>((r) => { land = r; });
            const { chain, calls } = fakeChain({
                waitFor: async () => { await landed; calls.push("waitFor"); return receipt(); },
            });
            const ex = new SwapExecutor(config({ chain, journal, build, spendCapUsdcMinor: u("1.50") } as never) as never);

            const first = ex.fill(order, quote, "p1:0");
            await new Promise((r) => setTimeout(r, 10)); // the first is now waiting for its receipt
            await expect(ex.fill(order, quote, "p2:0")).rejects.toThrow(WALLET_BUSY);
            expect(calls.filter((c) => c === "sign").length).toBe(1);
            expect(await journal.find("p2:0")).toBeNull();

            land();
            await first;
            // with the first one done, the second is judged against the cap the first left behind
            await expect(ex.fill(order, quote, "p2:0")).rejects.toThrow(/spend cap/);
        });

        it("sends a whole proposal under one lease, and gives it back afterwards", async () => {
            const journal = new MemoryJournal();
            const { chain } = fakeChain();
            const ex = executorWith(chain, journal);
            const r = await ex.exclusive(async () => {
                await ex.fill(order, quote, "p1:0");
                await ex.fill(order, quote, "p1:1");
                // nobody else gets in between the two
                expect(await journal.lease("someone-else", 60_000)).toBe(false);
                return "done";
            });
            expect(r).toEqual({ ok: true, value: "done" });
            expect(await journal.lease("someone-else", 60_000)).toBe(true);
        });

        it("lets a lease that was never given back run out", async () => {
            let now = 0;
            const journal = new MemoryJournal(() => new Date(now));
            expect(await journal.lease("dead", 90_000)).toBe(true);
            expect(await journal.lease("next", 90_000)).toBe(false);
            now = 90_001;
            expect(await journal.lease("next", 90_000)).toBe(true);
        });
    });

    describe("an order that stops before it is signed", () => {
        /** A chain whose USDC allowance is real state, so approvals and their withdrawal can be seen. */
        const withAllowance = (start: bigint, over: Partial<ChainAccess> = {}) => {
            let allowance = start;
            const fake = fakeChain({
                readUsdc: async (fn) => (fn === "balanceOf" ? u("100.00") : allowance),
                approve: async (_spender, amount) => { fake.calls.push(`approve:${amount}`); allowance = amount; return HASH; },
                ...over,
            });
            return { ...fake, allowance: () => allowance };
        };

        it("says which step stopped it, and leaves nothing in the journal", async () => {
            const journal = new MemoryJournal();
            const { chain, calls } = withAllowance(0n);
            const failing = async () => { throw new Error("Build expects 900 out, below the agreed floor of 990"); };
            const ex = new SwapExecutor(config({ chain, journal, build: failing } as never) as never);

            const err = await ex.fill(order, quote, "p1:2").catch((e: unknown) => e);
            expect(err).toBeInstanceOf(SwapNotSent);
            expect((err as SwapNotSent).step).toBe("route");
            expect((err as Error).message).toMatch(/NVDAc stopped at building the route: Build expects 900 out/);
            // nothing was approved, so nothing is taken back, and the claim is released for a retry
            expect(calls.some((c) => c.startsWith("approve"))).toBe(false);
            expect(await journal.find("p1:2")).toBeNull();
        });

        it("takes back the approval when the simulation then refuses the swap", async () => {
            // what 28 Nov left behind: MSFTc approved, the swap never sent, 0.020571 USDC still approved
            const journal = new MemoryJournal();
            const fake = withAllowance(0n, {
                simulate: async () => { throw new Error("execution reverted: TRANSFER_FROM_FAILED"); },
            });
            const err = await executorWith(fake.chain, journal).fill(order, quote, "p1:1").catch((e: unknown) => e);
            expect((err as SwapNotSent).step).toBe("simulation");
            expect(fake.calls.filter((c) => c.startsWith("approve"))).toEqual([`approve:${u("1.00")}`, "approve:0"]);
            expect(fake.allowance()).toBe(0n);
            expect(fake.calls).not.toContain("sign");
            expect(await journal.find("p1:1")).toBeNull();
        });

        it("approves exactly the order, replacing a larger allowance left from before", async () => {
            const fake = withAllowance(u("5.00"));
            await executorWith(fake.chain, new MemoryJournal()).fill(order, quote, "p1:0");
            expect(fake.calls.filter((c) => c.startsWith("approve"))).toEqual([`approve:${u("1.00")}`]);
        });
    });

    describe("reading after an approval, on an RPC whose nodes are not in step", () => {
        it("pins the simulation and the signing to the approval's block", async () => {
            const seen: { simulate?: bigint; sign?: bigint } = {};
            let allowance = 0n;
            const { chain } = fakeChain({
                readUsdc: async (fn) => (fn === "balanceOf" ? u("100.00") : allowance),
                approve: async (_s, amount) => { allowance = amount; return HASH; },
                waitFor: async () => ({ ...receipt(), blockNumber: 42n }),
                simulate: async (_tx, atBlock) => { seen.simulate = atBlock; },
                sign: async (_tx, atBlock) => { seen.sign = atBlock; return { hash: HASH, raw: RAW }; },
            });
            await executorWith(chain, new MemoryJournal()).fill(order, quote, "p1:0");
            expect(seen).toEqual({ simulate: 42n, sign: 42n });
        });

        it("withdraws the approval even when a lagging node says there is nothing to withdraw", async () => {
            // 28 Nov: the allowance read came back 0 from a node behind the approval, so nothing was sent
            const approvals: bigint[] = [];
            const { chain } = fakeChain({
                readUsdc: async (fn) => (fn === "balanceOf" ? u("100.00") : 0n), // always behind
                approve: async (_s, amount) => { approvals.push(amount); return HASH; },
                simulate: async () => { throw new Error("execution reverted: TransferHelper: TRANSFER_FROM_FAILED"); },
            });
            await expect(executorWith(chain, new MemoryJournal()).fill(order, quote, "p1:1")).rejects.toThrow(/simulation/);
            expect(approvals).toEqual([u("1.00"), 0n]);
        });

        it("retries a node that has not reached the block, and never retries a revert", async () => {
            let calls = 0;
            const behind = async () => { if (++calls < 3) throw new Error("header not found"); return "answer"; };
            expect(await pinnedTo(42n, behind)).toBe("answer");
            expect(calls).toBe(3);

            let reverts = 0;
            const revert = async () => { reverts++; throw new Error("execution reverted: TRANSFER_FROM_FAILED"); };
            await expect(pinnedTo(42n, revert)).rejects.toThrow(/reverted/);
            expect(reverts).toBe(1);
        });
    });
});
