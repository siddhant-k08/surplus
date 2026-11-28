import { AsyncLocalStorage } from "node:async_hooks";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { openFacilitator, type FacilitatorChoice } from "./facilitator";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
    Treasury,
    backing,
    positionsFromLedger,
    unsellable,
    partlyUnrecorded,
    BASE_REGISTRY,
    appendFacts,
    realizedSales,
    reconcileInternal,
    scanBriefs,
    loadLatestBrief,
    EIP712_DOMAIN_TYPE,
    formatUsdc,
    type Ledger,
    type LedgerSink,
    type LedgerSource,
    type LedgerTx,
    type MandateStore,
    type MandateTerms,
    type MandateVersion,
    type InvestmentGap,
    type PositionReconciliation,
    type SavedBrief,
    type ExitCandidate,
} from "@surplus/core";

/** How the portfolio sits against its targets, as the owner's desk reads it. */
const driftView = (d: import("@surplus/core").Drift) => ({
    totalUsdcMinor: d.totalUsdc.toString(),
    /** Held under no theme the mandate funds, so never trimmed. */
    untargetedUsdcMinor: d.untargetedUsdc.toString(),
    themes: d.themes.map((t) => ({
        theme: t.theme,
        valueUsdcMinor: t.valueUsdc.toString(),
        actualBps: t.actualBps,
        // Renormalised over the themes that hold something: a theme the research found nothing for
        // holds nothing, and counting its target would make every funded theme look over-weight.
        targetBps: t.targetBps,
        driftBps: t.driftBps,
        excessUsdcMinor: t.excessUsdc.toString(),
        overBand: t.overBand,
    })),
});

/** One exit, as the owner's desk reads it. Money as decimal strings, never numbers. */
const exitView = (c: ExitCandidate) => ({
    asset: c.asset,
    symbol: c.symbol,
    theme: c.theme,
    units: c.units.toString(),
    valueUsdcMinor: c.valueUsdc.toString(),
    costUsdcMinor: c.costUsdc.toString(),
    moveBps: c.moveBps,
    reason: c.reason,
    // Why this move is not a market move, when it is not one. Surfaced on the candidate itself so the
    // owner reading a -6596 bps "loss" sees the reason next to the number rather than nowhere.
    caveat: c.caveat ?? null,
});
import type { ApiConfig } from "./config";
import {
    MemorySessionStore, requireOwnerAccess, verifyLogin, loginPayload,
    SESSION_COOKIE, SESSION_TTL_MS, readCookie, type SessionStore,
} from "./session";
import { UNATTRIBUTED, type InvestingEngine } from "./investing";
import { normalizeThemes, type ResearchService } from "./research";
import { recoveryPayload, verifyRecovery } from "./recovery";
import { MemoryThrottle, limit, type Throttle } from "./throttle";
import { log, errorFields } from "./log";
import { parseTermsUpdate, changedTerms } from "./terms";
import { newReceiptId, type ReceiptStore } from "./receipts";

export const BRIEF_ROUTE = "/brief";

/**
 * Which brief the handler actually served, readable by the settlement hook.
 *
 * The hook runs after the handler in the same request, but it is not given the response, so it used to ask
 * for "the newest brief" instead. That is wrong whenever the handler served something else: a cached
 * custom brief, or any brief at all once a concurrent request has written a newer one. Revenue would then
 * be attributed to a brief the buyer never bought.
 */
interface ServedContext {
    briefId?: string;
    /** Where the served brief lives, so a receipt can find it again. */
    source?: "catalogue" | "custom";
    /**
     * The receipt secret handed to the buyer in this response.
     *
     * Minted in the handler because settlement happens after the handler returns, so the response has to
     * carry it before the transaction exists. The hook binds the two once the payment settles; if it
     * never settles, the id was never stored and looking it up simply finds nothing.
     */
    receiptId?: string;
}
const servedStore = new AsyncLocalStorage<ServedContext>();

/** Records the brief this request served, so settlement can attribute the sale to it. */
export function noteServedBrief(briefId: string, source: "catalogue" | "custom" = "catalogue"): string {
    const ctx = servedStore.getStore();
    const receiptId = newReceiptId();
    if (ctx !== undefined) {
        ctx.briefId = briefId;
        ctx.source = source;
        ctx.receiptId = receiptId;
    }
    return receiptId;
}
export const RESEARCH_ROUTE = "/research";

export interface BookedSale {
    transaction: string;
    payer: string | undefined;
    amountUsdcMinor: bigint;
    briefId: string;
    at: string;
}

/** Why a settlement did or did not become ledger revenue. */
export type BookingVerdict = "booked" | "not_settled" | "wrong_asset" | "zero_amount";

export interface SettlementFacts {
    success: boolean;
    transaction: string;
    payer?: string | undefined;
    /** Actual settled amount in atomic units, when the scheme reports one. */
    amount?: string | undefined;
    /** The amount that was required, also in atomic units. */
    requiredAmount: string;
    asset: string;
}

/**
 * Can this instance reach the payment facilitator, and how fast.
 *
 * Selling depends on it: settlement goes through the facilitator, so an instance that cannot reach it
 * cannot complete a purchase however healthy everything else looks. One request hung here for 90
 * seconds and the only way to find that out was a buyer losing a purchase and a dig through host logs.
 *
 * It is reported, not fatal. An unreachable facilitator stops sales but breaks neither the books nor
 * storage, and flapping this endpoint on someone else's outage would make it useless for the two faults
 * it exists to catch. The timeout is short on purpose: this answers a question, it does not wait on one.
 */
export async function facilitatorReach(
    choice: { kind: "hosted" | "local"; detail: string },
    url: string,
): Promise<{ ok: boolean; ms: number; detail?: string }> {
    const started = Date.now();
    // Nothing to reach: this process settles. Asking the network whether it can hear itself would
    // answer a question nobody asked, and a hosted url it is not using would be the wrong thing to ping.
    // What can still fail here is the chain and the gas balance, and those surface on a settlement
    // attempt rather than on a health check that must stay cheap.
    if (choice.kind === "local") return { ok: true, ms: 0, detail: choice.detail };
    try {
        const res = await fetch(`${url.replace(/\/+$/, "")}/supported`, {
            method: "GET",
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(3000),
        });
        return res.ok
            ? { ok: true, ms: Date.now() - started }
            : { ok: false, ms: Date.now() - started, detail: `answered ${res.status}` };
    } catch (e) {
        return {
            ok: false,
            ms: Date.now() - started,
            detail: e instanceof Error && e.name === "TimeoutError" ? "no answer in 3s" : "unreachable",
        };
    }
}

/**
 * Turns a settled payment into ledger revenue, or explains why it did not.
 *
 * Kept separate from the hook so the money rules can be tested without a real payment. The amount is booked
 * as USDC minor units only when the asset is the expected USDC, because atomic units of some other token
 * would be a different quantity entirely. The ledger key is the settlement transaction, so a replayed
 * settlement is idempotent rather than double counted.
 */
export function bookSettlement(args: {
    treasury: Treasury;
    sales: BookedSale[];
    expectedAsset: string;
    briefId: string;
    facts: SettlementFacts;
    at?: Date;
}): BookingVerdict {
    const { treasury, sales, expectedAsset, briefId, facts } = args;
    if (!facts.success) return "not_settled";
    if (facts.asset.toLowerCase() !== expectedAsset.toLowerCase()) return "wrong_asset";

    const amount = BigInt(facts.amount ?? facts.requiredAmount);
    if (amount <= 0n) return "zero_amount";

    treasury.receivePayment({
        id: `x402:${facts.transaction}`,
        briefId,
        amount,
        txHash: facts.transaction,
        memo: briefId, // provenance: a persisted entry should say which brief was sold
    });
    if (!sales.some((s) => s.transaction === facts.transaction)) {
        sales.push({
            transaction: facts.transaction,
            payer: facts.payer,
            amountUsdcMinor: amount,
            briefId,
            at: (args.at ?? new Date()).toISOString(),
        });
    }
    return "booked";
}

/**
 * Writes a settled sale down: the buyer's receipt, then the ledger.
 *
 * Separate from the hook so the failure path can be tested, because the failure path is the interesting
 * one. The payment middleware holds the buyer's response until settlement finishes, so by the time this
 * returns the sale is durable and only then is the brief released.
 *
 * It never throws. The money has already moved onchain: aborting here would tell the buyer their payment
 * failed when they have been charged, and they would not get the brief either. A storage failure is
 * logged in a form that can be reconciled against the chain by hand instead.
 */
export async function persistSale(args: {
    receipts?: ReceiptStore;
    sink?: LedgerSink & LedgerSource;
    ledger: Ledger;
    persistedId: number;
    served?: { briefId?: string; source?: "catalogue" | "custom"; receiptId?: string } | undefined;
    transaction: string;
    amountUsdcMinor: bigint;
    payer?: string;
    /** The network this settled on, stored so a receipt can link to the right explorer later. */
    network?: string;
}): Promise<number> {
    const { served } = args;
    try {
        if (args.receipts !== undefined && served?.receiptId !== undefined && served.briefId !== undefined) {
            await args.receipts.issue({
                id: served.receiptId,
                briefId: served.briefId,
                source: served.source ?? "catalogue",
                transaction: args.transaction,
                amountUsdcMinor: args.amountUsdcMinor.toString(),
                at: new Date().toISOString(),
                // the buyer's only way back if this response never reaches them
                ...(args.payer !== undefined && { payer: args.payer }),
                ...(args.network !== undefined && { network: args.network }),
            });
        }
        let persistedId = args.persistedId;
        if (args.sink !== undefined) {
            // A sale is a fact, so another instance writing first moves it rather than drops it.
            persistedId = await appendFacts(args.ledger, args.sink, persistedId);
        }
        console.log(`booked ${formatUsdc(args.amountUsdcMinor)} USDC (tx ${args.transaction})`);
        return persistedId;
    } catch (e) {
        // The one line worth its own alert. Everything needed to reconcile it against Base by hand is
        // a field here, including the transaction, which is why redaction never masks hashes.
        log.error("sale_not_recorded", "money received but not recorded; reconcile against Base by hand", {
            transaction: args.transaction,
            amountUsdcMinor: args.amountUsdcMinor.toString(),
            briefId: served?.briefId ?? UNATTRIBUTED,
            payer: args.payer ?? null,
            receiptId: served?.receiptId ?? null,
            ...errorFields(e),
        });
        return args.persistedId;
    }
}

export interface ServerDeps {
    config: ApiConfig;
    /** The owner's mandate. Shared with the investing engine so both see the same version. */
    mandates: MandateStore;
    /**
     * The newest brief in the owner's catalogue. Overridable so tests can run without the directory.
     *
     * Allowed to return a promise, because a brief may be stored in a database rather than a file.
     */
    readBrief?: () => SavedBrief | Promise<SavedBrief>;
    /**
     * Every brief in the owner's catalogue, newest first.
     *
     * Separate from `readBrief` because the public themes and filings pages describe the whole body
     * of work, not the latest piece of it. Absent means those routes are not mounted at all rather
     * than answering an empty list that looks like "the agent has read nothing".
     */
    catalogueBriefs?: () => Promise<SavedBrief[]>;
    /** Who settles payments. Chosen from the environment otherwise; injected by tests. */
    facilitator?: FacilitatorChoice;
    /** Already loaded, because storage is async and `buildServer` is not. */
    ledger?: Ledger;
    /** Where new entries go. Absent means nothing is persisted. */
    sink?: LedgerSink & LedgerSource;
    /** When given, the owner-gated investing routes are mounted. */
    engine?: InvestingEngine;
    /** When given, the paid on-demand research route is mounted. */
    research?: ResearchService;
    /** Shared so tests can drive sign-in; one is made per server otherwise. */
    sessions?: SessionStore;
    /**
     * What pressing execute would actually do.
     *
     * Config alone cannot answer this: `INVEST_MODE=mainnet` with no key still simulates. An owner
     * about to approve a trade needs the real answer, not the configured intention.
     */
    executionStatus?: () => Promise<ExecutionStatusView>;
    /**
     * What the wallet actually holds, against what the books say it bought.
     *
     * Absent when there is no executor, because there is then nothing onchain to compare: simulated
     * fills buy nothing, and saying "reconciled" about them would be worse than saying nothing.
     */
    positions?: () => Promise<PositionReconciliation>;
    /**
     * Whether storage is answering. Absent means the question is not asked and health says so.
     *
     * Checked on every health request rather than cached from start-up: a process that started fine and
     * has since lost its database is exactly the state a monitor needs to catch.
     */
    storageCheck?: () => Promise<{ ok: boolean; detail?: string }>;
    /** Injected like storageCheck, so a test never reaches the network to answer a health check. */
    facilitatorCheck?: () => Promise<{ ok: boolean; ms: number; detail?: string }>;
    /**
     * The ceiling on the free routes that do work. One is made per server otherwise.
     *
     * Shared across instances in a real deployment: a per-process limiter on a host that runs many
     * instances is a limit multiplied by however many happen to be running.
     */
    throttle?: Throttle;
    /** When given, a paid request returns a receipt the buyer can come back to. */
    receipts?: ReceiptStore;
    /**
     * Which storage is live, reported by `GET /health`.
     *
     * Worth a field of its own because it is the one deployment mistake that does not announce itself:
     * on a host that replaces the process between requests, the files keep working right up to the
     * moment an instance is recycled and a settlement turns out to be missing. A monitor can see this.
     */
    storage?: "files" | "postgres";
    /**
     * Finds a brief by id for a receipt lookup.
     *
     * A receipt can name any brief ever sold, not just the newest, so this scans rather than reusing
     * `readBrief`. Injectable because the directories are the server's business, not a test's.
     */
    findBrief?: (
        briefId: string,
        source: "catalogue" | "custom",
    ) => SavedBrief | null | Promise<SavedBrief | null>;
    /**
     * Creates and persists a new mandate version from the owner's terms.
     *
     * Passed in rather than done here so the server never holds the means to change a user constraint on
     * its own: without this the update route refuses.
     */
    updateMandate?: (terms: MandateTerms) => MandateVersion | Promise<MandateVersion>;
}

/**
 * Rebuilds the sales list from ledger entries rather than storing it twice.
 *
 * Delegates to core's `realizedSales`, which is the single answer to what the agent actually earned, so
 * this endpoint and the investing loop cannot disagree about it. The payer is not kept in the ledger; it
 * lives in the settlement record, so a restored sale has none.
 */
export function salesFromLedger(entries: readonly LedgerTx[]): BookedSale[] {
    return realizedSales(entries).map((s) => ({
        transaction: s.transaction,
        payer: undefined,
        amountUsdcMinor: s.amountUsdcMinor,
        briefId: s.briefId ?? "unknown", // older entries predate the structured field
        at: s.at,
    }));
}

/**
 * How far the agent is from a trade, as JSON.
 *
 * Worth returning rather than leaving the desk to work out: "nothing to invest" is the agent behaving
 * correctly, and an owner still needs to know whether that is one sale away or a hundred.
 */
export function gapView(g: InvestmentGap) {
    return {
        canInvest: g.canInvest,
        shortfallUsdcMinor: g.shortfall.toString(),
        reserveGapUsdcMinor: g.reserveGap.toString(),
        surplusNeededUsdcMinor: g.surplusNeeded.toString(),
        revenueNeededUsdcMinor: g.revenueNeeded.toString(),
    };
}

/** What the agent would do onchain if the owner executed right now. */
export interface ExecutionStatusView {
    /** True only when a real swap would be sent: mainnet, an executor, a key, a cap. */
    willSendRealSwaps: boolean;
    /** Why not, when it would not. */
    why?: string;
    /** The wallet the swaps would come from. */
    address?: string;
    capUsdcMinor?: string;
    spentUsdcMinor?: string;
    remainingUsdcMinor?: string;
    /** Transactions that were signed and whose outcome is not yet known. */
    unresolved: { key: string; symbol: string; txHash?: string | undefined; usdcInMinor: string }[];
}

/** Mandate version as JSON, with every limit as a decimal string of minor units. */
export function mandateView(m: MandateVersion) {
    return {
        version: m.version,
        hash: m.hash,
        prevHash: m.prevHash,
        createdAt: m.createdAt,
        terms: {
            eligible: m.terms.eligible,
            themes: m.terms.themes,
            maxCompanyBps: m.terms.maxCompanyBps,
            investShareBps: m.terms.investShareBps,
            maxSlippageBps: m.terms.maxSlippageBps,
            driftToleranceBps: m.terms.driftToleranceBps,
            approvalExpirySeconds: m.terms.approvalExpirySeconds,
            maxTradeUsdc: m.terms.maxTradeUsdc.toString(),
            minTradeUsdc: m.terms.minTradeUsdc.toString(),
            reserveTargetUsdc: m.terms.reserveTargetUsdc.toString(),
            // Optional in core, so it is reported only when the owner has actually set it. Sending false
            // for an unset term would show a constraint in the desk that the mandate does not carry.
            ...(m.terms.investOnlyWhenAhead !== undefined && { investOnlyWhenAhead: m.terms.investOnlyWhenAhead }),
            ...(m.terms.takeProfitBps !== undefined && { takeProfitBps: m.terms.takeProfitBps }),
            ...(m.terms.stopLossBps !== undefined && { stopLossBps: m.terms.stopLossBps }),
            ...(m.terms.rebalanceBandBps !== undefined && { rebalanceBandBps: m.terms.rebalanceBandBps }),
        },
    };
}

/** How long the edge may serve a public catalogue answer, and how long a stale one while it refetches. */
export const EDGE_CACHE = "public, max-age=0, s-maxage=30, stale-while-revalidate=60";

export interface BuiltServer {
    app: Express;
    sessions: SessionStore;
    treasury: Treasury;
    sales: BookedSale[];
}

/**
 * Builds the paid research endpoint.
 *
 * Money is booked in an `onAfterSettle` hook, not in the route handler, so revenue is recorded only once the
 * facilitator reports a settled payment. The ledger entry is idempotent on the settlement transaction, so a
 * retried or replayed request cannot book the same sale twice.
 *
 * The brief itself is served by the handler. Research output is informational and is not investment advice;
 * every claim carries the quote it came from so a reader can check it.
 */
export function buildServer(deps: ServerDeps): BuiltServer {
    const { config, mandates } = deps;
    const readBrief = deps.readBrief ?? ((): SavedBrief => loadLatestBrief(config.briefsDir));
    const findBrief = deps.findBrief ?? ((briefId: string, source: "catalogue" | "custom"): SavedBrief | null => {
        const dir = source === "custom" ? config.customBriefsDir : config.briefsDir;
        return scanBriefs(dir).briefs.find((b) => b.brief.id === briefId) ?? null;
    });
    // storage may be async; these two are the only places a brief is read on a request's path
    const newestBrief = async (): Promise<SavedBrief> => readBrief();
    const briefById = async (id: string, source: "catalogue" | "custom"): Promise<SavedBrief | null> =>
        findBrief(id, source);

    // Replaying the stored entries restores the balances and, importantly, the dedup index: a settlement
    // that arrives again after a restart is refused by the ledger rather than booked a second time.
    const ledger = deps.ledger;
    const treasury = new Treasury({ mode: config.mode, mandates, ...(ledger && { ledger }) });
    const sales: BookedSale[] = ledger ? salesFromLedger(ledger.all()) : [];
    let persistedId = ledger ? (ledger.all().at(-1)?.id ?? 0) : 0;

    // Someone else's server or this process, decided by X402_FACILITATOR. The resource server takes a
    // client of verify, settle and getSupported either way, so the choice changes who pays the gas and
    // which networks can be served, and nothing else about this file.
    const facilitator = deps.facilitator ?? openFacilitator(config);
    const resourceServer = new x402ResourceServer(facilitator.client as never)
        .register(config.network, new ExactEvmScheme())
        .onAfterSettle(async (ctx) => {
            const { result, requirements } = ctx;
            const verdict = bookSettlement({
                treasury,
                sales,
                expectedAsset: config.expectedAsset,
                // never fall back to "the newest brief": attributing a sale to the wrong brief is worse
                // than recording that it is unknown, which `syncRevenue` reports as unattributed
                briefId: servedStore.getStore()?.briefId ?? UNATTRIBUTED,
                facts: {
                    success: result.success,
                    transaction: result.transaction,
                    payer: result.payer,
                    amount: result.amount,
                    requiredAmount: requirements.amount,
                    asset: requirements.asset,
                },
            });
            if (verdict === "wrong_asset") {
                log.warn("settled_wrong_asset", "settled payment in an unexpected asset; no revenue booked", {
                    asset: requirements.asset,
                    expected: config.expectedAsset,
                    transaction: result.transaction,
                });
            } else if (verdict === "booked") {
                const amount = BigInt(result.amount ?? requirements.amount);
                persistedId = await persistSale({
                    ...(deps.receipts !== undefined && { receipts: deps.receipts }),
                    ...(deps.sink !== undefined && { sink: deps.sink }),
                    ledger: treasury.ledger,
                    persistedId,
                    served: servedStore.getStore(),
                    transaction: result.transaction,
                    amountUsdcMinor: amount,
                    ...(result.payer !== undefined && { payer: result.payer }),
                    network: config.network,
                });
            }
        });

    const app = express();
    app.disable("x-powered-by");

    // Headers every response carries. The app is same-origin and has no third-party anything, so the
    // policy can be strict: no framing, no sniffing, no referrer leaking a receipt link to another site.
    // Fonts are served from this origin too (apps/web/public/fonts).
    app.use((_req, res, next) => {
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("x-frame-options", "DENY");
        res.setHeader("referrer-policy", "no-referrer");
        // Not "same-origin": that cuts the page off from the Coinbase Wallet popup it opens itself,
        // so connecting and signing hang with no error. Allowing popups keeps the isolation from
        // any other window that opens this one.
        res.setHeader("cross-origin-opener-policy", "same-origin-allow-popups");
        res.setHeader(
            "content-security-policy",
            [
                "default-src 'self'",
                "script-src 'self'",
                "style-src 'self' 'unsafe-inline'",
                "font-src 'self'",
                "img-src 'self' data:",
                // The Coinbase Wallet SDK answers read calls through the chain's public RPC and its
                // own, and the mobile app is reached through WalletLink. Without these the wallet
                // connects and then cannot read a thing.
                "connect-src 'self' https://mainnet.base.org https://sepolia.base.org https://rpc.wallet.coinbase.com https://www.walletlink.org wss://www.walletlink.org",
                "frame-ancestors 'none'",
                "base-uri 'none'",
                "form-action 'self'",
            ].join("; "),
        );
        next();
    });
    app.use((_req, _res, next) => servedStore.run({}, next));
    // a small cap: these bodies carry an id, never a document
    app.use(express.json({ limit: "16kb" }));

    const sessions = deps.sessions ?? new MemorySessionStore();
    const owner = requireOwnerAccess({ token: config.ownerToken, sessions });
    const throttle = deps.throttle ?? new MemoryThrottle();
    // Generous for a person, pointless for a script. The nonce routes write a row per call, so these
    // are what stops an anonymous caller growing a table in someone else's database.
    const slow = (name: string, max = 20) => limit({ throttle, name, max, windowMs: 60_000 });

    // ---- sign in with the owner wallet ----
    //
    // The nonce is single use and expires, the signature is EIP-712 bound to the chain, and the
    // recovered address must equal the configured owner. The session rides in an httpOnly,
    // SameSite=Strict cookie so another origin cannot use it, and it never contains the owner token.
    app.post("/auth/nonce", slow("auth-nonce"), async (_req: Request, res: Response) => {
        const { nonce, issuedAt } = await sessions.issueNonce();
        const payload = loginPayload({
            address: config.ownerAddress, nonce, issuedAt, chainId: config.approvalChainId,
        });
        // issuedAt is a uint256 in the typed data, so it crosses the wire as a decimal string. The domain
        // type is declared here for the wallet that will sign this; viem infers it, a browser wallet does
        // not have to.
        res.json({
            ...payload,
            types: { EIP712Domain: EIP712_DOMAIN_TYPE, ...payload.types },
            message: { ...payload.message, issuedAt: payload.message.issuedAt.toString() },
        });
    });

    app.post("/auth/verify", slow("auth-verify"), async (req: Request, res: Response) => {
        const body = req.body as { signature?: unknown; nonce?: unknown } | undefined;
        if (typeof body?.signature !== "string" || typeof body.nonce !== "string") {
            return void res.status(400).json({ error: "signature and nonce are required" });
        }
        const issuedAt = await sessions.consumeNonce(body.nonce);
        if (issuedAt === null) {
            return void res.status(400).json({ error: "that sign-in request expired or was already used" });
        }
        const verdict = await verifyLogin({
            signature: body.signature,
            nonce: body.nonce,
            issuedAt,
            chainId: config.approvalChainId,
            ownerAddress: config.ownerAddress,
        });
        if (!verdict.ok) return void res.status(401).json({ error: verdict.reason });

        const { token, expiresAt } = await sessions.open(verdict.address);
        res.cookie(SESSION_COOKIE, token, {
            httpOnly: true,
            sameSite: "strict",
            secure: config.cookieSecure,
            maxAge: SESSION_TTL_MS,
            path: "/",
        });
        res.json({ address: verdict.address, expiresAt });
    });

    app.post("/auth/logout", async (req: Request, res: Response) => {
        const cookie = readCookie(req.header("cookie"), SESSION_COOKIE);
        if (cookie !== null) await sessions.close(cookie);
        res.clearCookie(SESSION_COOKIE, { path: "/" });
        res.json({ signedOut: true });
    });

    app.get("/auth/me", async (req: Request, res: Response) => {
        const cookie = readCookie(req.header("cookie"), SESSION_COOKIE);
        const address = cookie === null ? null : await sessions.whoIs(cookie);
        res.json({ signedIn: address !== null, address });
    });

    app.use(
        paymentMiddleware(
            {
                [`GET ${BRIEF_ROUTE}`]: {
                    accepts: [
                        {
                            scheme: "exact",
                            price: config.priceUsd,
                            network: config.network,
                            payTo: config.payTo,
                        },
                    ],
                    description: "Cited, multi-theme tokenized-stock research brief. Informational only, not investment advice.",
                    mimeType: "application/json",
                },
                ...(deps.research === undefined ? {} : {
                    [`POST ${RESEARCH_ROUTE}`]: {
                        accepts: [
                            {
                                scheme: "exact",
                                price: config.researchPriceUsd,
                                network: config.network,
                                payTo: config.payTo,
                            },
                        ],
                        description: "A brief generated for the themes you send. Informational only, not investment advice.",
                        mimeType: "application/json",
                    },
                }),
            },
            resourceServer,
        ),
    );

    // The public catalogue is the same for everyone and changes when a brief is added or a sale lands,
    // so the host's edge may keep a successful answer for 30 seconds and serve it from near the reader:
    // otherwise every landing-page visit waits on this function, a cold start and a database query in
    // another continent. Only a 2xx is shared, decided as the status is written, so a 503 from a
    // database blip is never served to the next visitor.
    app.use("/catalogue", (req: Request, res: Response, next: NextFunction) => {
        if (req.method !== "GET") return next();
        const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => Response;
        res.writeHead = ((status: number, ...rest: unknown[]) => {
            if (status >= 200 && status < 300) res.setHeader("cache-control", EDGE_CACHE);
            return writeHead(status, ...rest);
        }) as typeof res.writeHead;
        next();
    });

    // free: enough to see what the endpoint sells and on which network, without paying
    /**
     * What the agent researches, and what it has read. Both public, both derived from the catalogue.
     *
     * Neither leaks anything a buyer paid for. A theme id is the name of a question; a filing is a
     * public SEC document with a public URL. The claims and quotes that connect the two are the
     * product, and they stay behind the paywall.
     */
    if (deps.catalogueBriefs !== undefined) {
        const catalogueBriefs = deps.catalogueBriefs;

        app.get("/catalogue/themes", async (_req: Request, res: Response) => {
            const briefs = await catalogueBriefs();
            const seen = new Map<string, { id: string; briefs: number; companies: number; gaps: number; symbols: string[] }>();
            for (const saved of briefs) {
                for (const theme of saved.brief.themes) {
                    const row = seen.get(theme.themeId) ?? { id: theme.themeId, briefs: 0, companies: 0, gaps: 0, symbols: [] };
                    row.briefs += 1;
                    if (theme.gap) row.gaps += 1;
                    for (const fit of theme.fits) {
                        if (!row.symbols.includes(fit.symbol)) row.symbols.push(fit.symbol);
                    }
                    row.companies = row.symbols.length;
                    seen.set(theme.themeId, row);
                }
            }
            const buyable = new Set(BASE_REGISTRY.map((r) => r.symbol));
            res.json({
                tradable: [...new Set([...seen.values()].flatMap((t) => t.symbols))].filter((s) => buyable.has(s)),
                themes: [...seen.values()].sort((a, b) => b.briefs - a.briefs || a.id.localeCompare(b.id)),
                briefs: briefs.length,
            });
        });

        app.get("/catalogue/filings", async (_req: Request, res: Response) => {
            const briefs = await catalogueBriefs();
            const seen = new Map<string, {
                id: string; title: string; publisher: string; url: string;
                publishedAt: string | null; citedBy: number;
            }>();
            for (const saved of briefs) {
                for (const source of saved.brief.sources) {
                    const row = seen.get(source.id);
                    if (row === undefined) {
                        seen.set(source.id, {
                            id: source.id,
                            title: source.title,
                            publisher: source.publisher,
                            url: source.url,
                            publishedAt: source.publishedAt ?? null,
                            citedBy: 1,
                        });
                    } else {
                        row.citedBy += 1;
                    }
                }
            }
            // newest first, and an undated filing sorts last rather than pretending to be old
            const filings = [...seen.values()].sort((a, b) => {
                if (a.publishedAt === b.publishedAt) return a.title.localeCompare(b.title);
                if (a.publishedAt === null) return 1;
                if (b.publishedAt === null) return -1;
                return b.publishedAt.localeCompare(a.publishedAt);
            });
            res.json({ filings, briefs: briefs.length });
        });
    }

    /**
     * What the agent has put behind its own research, in public.
     *
     * This is the one claim Surplus makes that a buyer cannot check from the brief alone: that the agent
     * spends its own revenue on the companies its research points at. A proof that only the owner can
     * read is not a proof, so this route takes no token. It carries less than `/invest/ledger` does: how
     * much went into which token under which theme of which brief, and the transaction when there was
     * one. It says nothing about costs, the reserve, what is uninvested, or the owner's float.
     *
     * `simulated` is the field that matters most. While fills are simulated this whole response
     * describes money the agent decided to spend, not money that moved, and anything rendering it has
     * to say so.
     */
    if (deps.engine !== undefined) {
        const engine = deps.engine;
        const symbols = new Map(BASE_REGISTRY.map((t) => [t.address.toLowerCase(), t.symbol]));

        app.get("/catalogue/backing", (_req: Request, res: Response) => {
            const r = backing(engine.treasury.ledger.all());
            res.json({
                // The headline: everything the agent has committed on the strength of its own briefs.
                // Deliberately not the same as `totalUsdcIn`, which includes positions no brief justified.
                attributedUsdcMinor: r.briefs.reduce((a, b) => a + b.usdcIn, 0n).toString(),
                totalUsdcMinor: r.totalUsdcIn.toString(),
                unattributed: {
                    usdcMinor: r.unattributed.usdcIn.toString(),
                    fills: r.unattributed.fills,
                },
                briefs: r.briefs.map((b) => ({
                    briefId: b.briefId,
                    usdcMinor: b.usdcIn.toString(),
                    mode: b.mode,
                    simulated: b.simulated,
                    fills: b.fills,
                    /** Exits out of this brief's positions. A holding fully sold is gone from the list. */
                    sales: b.sales,
                    onchainFills: b.onchainFills,
                    firstAt: b.firstAt,
                    lastAt: b.lastAt,
                    themes: b.themes.map((t) => ({
                        theme: t.theme,
                        usdcMinor: t.usdcIn.toString(),
                        assets: t.assets.map((a) => ({
                            asset: a.asset,
                            // A token outside Base's registry should never have been bought, so a missing
                            // symbol is reported as missing rather than filled in from the ledger memo.
                            symbol: symbols.get(a.asset) ?? null,
                            usdcMinor: a.usdcIn.toString(),
                            fills: a.fills,
                            sales: a.sales,
                            onchainFills: a.onchainFills,
                            transactions: a.transactions,
                        })),
                    })),
                })),
            });
        });
    }

    app.get("/health", async (_req: Request, res: Response) => {
        let briefId: string | null = null;
        let createdAt: string | null = null;
        try {
            const saved = await newestBrief();
            briefId = saved.brief.id;
            createdAt = saved.brief.createdAt;
        } catch {
            briefId = null;
        }

        // The three things that can be wrong while every route still answers: storage gone since
        // start-up, books that no longer reconcile, and nothing to sell. The first two make this
        // unhealthy, because both mean the agent cannot do its job correctly. An empty catalogue is
        // reported but is not a fault: a new deployment has one until the first brief is written.
        const storage = deps.storageCheck === undefined
            ? { ok: true, detail: "not checked" }
            : await deps.storageCheck();
        const books = reconcileInternal(treasury.ledger);
        const reach = deps.facilitatorCheck === undefined
            ? { ok: true, ms: 0, detail: "not checked" }
            : await deps.facilitatorCheck();
        const healthy = storage.ok && books.ok;

        res.status(healthy ? 200 : 503).json({
            ok: healthy,
            mode: config.mode,
            storage: deps.storage ?? "none",
            checks: {
                storage: storage.ok ? "ok" : "unreachable",
                ...(storage.detail !== undefined && { storageDetail: storage.detail }),
                books: books.ok ? "reconciled" : "unreconciled",
                ...(books.ok ? {} : { bookIssues: books.issues }),
                catalogue: briefId === null ? "empty" : "ok",
                facilitator: reach.ok ? "ok" : "unreachable",
                facilitatorMs: reach.ms,
                ...(reach.detail !== undefined && { facilitatorDetail: reach.detail }),
            },
            network: config.network,
            // What is actually settling, not what is configured: with a local facilitator there is no
            // url, and reporting one would describe a server this process is not talking to.
            facilitator: facilitator.detail,
            facilitatorKind: facilitator.kind,
            payTo: config.payTo,
            price: config.priceUsd,
            asset: config.expectedAsset,
            route: BRIEF_ROUTE,
            ledgerPublic: config.publicLedger,
            // Where this instance is actually running, which turns out to decide whether it can sell at
            // all: from one region the payment facilitator was simply unreachable. The host sets this, so
            // it is the ground truth that a dashboard setting and a log field only claim to describe.
            region: process.env.VERCEL_REGION ?? "local",
            latestBrief: briefId,
            latestBriefCreatedAt: createdAt,
            salesBooked: sales.length,
        });
    });

    app.get(BRIEF_ROUTE, async (_req: Request, res: Response) => {
        const saved = await newestBrief();
        const receiptId = noteServedBrief(saved.brief.id, "catalogue");
        res.json({
            brief: saved.brief,
            provider: saved.provider,
            model: saved.model,
            disclaimer: saved.brief.disclaimer,
            receipt: { id: receiptId, url: `/r/${receiptId}` },
        });
    });

    // Paid, on demand: a brief for the buyer's own themes.
    //
    // The scheme's flow is `authorization`: the payment is verified before this handler runs and settled
    // after it returns, and a handler that throws cancels the verified payment (`handler_threw`). So a
    // failed generation must propagate rather than be swallowed: the buyer is then not charged for a brief
    // they never received. Invalid themes are refused the same way, before any model call is made.
    if (deps.research !== undefined) {
        const research = deps.research;
        app.post(RESEARCH_ROUTE, async (req: Request, res: Response, next: NextFunction) => {
            const parsed = normalizeThemes((req.body as { themes?: unknown } | undefined)?.themes);
            if (!parsed.ok) {
                res.status(400).json({ error: "themes were not accepted", details: parsed.errors });
                return;
            }
            try {
                const outcome = await research.obtain(parsed.themes);
                const receiptId = noteServedBrief(outcome.saved.brief.id, "custom");
                res.json({
                    receipt: { id: receiptId, url: `/r/${receiptId}` },
                    brief: outcome.saved.brief,
                    provider: outcome.saved.provider,
                    model: outcome.saved.model,
                    cached: outcome.cached,
                    disclaimer: outcome.saved.brief.disclaimer,
                    generation: {
                        costUsdcMinor: outcome.costUsdcMinor.toString(),
                        validationIssues: outcome.issues,
                        droppedByVerification: outcome.rejected,
                    },
                });
            } catch (e) {
                // let the SDK cancel the verified payment rather than charging for nothing
                next(e instanceof Error ? e : new Error(String(e)));
            }
        });
    }

    // The chronological sales book. Public only when the operator opts in with PUBLIC_LEDGER=true;
    // otherwise it needs the owner token, because it is the operator's whole financial history.
    const ledgerGuards = config.publicLedger ? [] : [owner];
    app.get("/ledger", ...ledgerGuards, (_req: Request, res: Response) => {
        res.json({
            mode: config.mode,
            entries: treasury.ledger.all().map((e) => ({
                id: e.id,
                type: e.type,
                mode: e.mode,
                at: e.at,
                memo: e.memo ?? null,
                txHash: e.txHash ?? null,
                lines: e.lines.map((l) => ({ account: l.account, amount: l.amount.toString() })),
            })),
            sales: sales.map((s) => ({ ...s, amountUsdcMinor: s.amountUsdcMinor.toString() })),
        });
    });

    // A buyer comes back to what they bought. The id is the secret; the transaction beside it is proof
    // they can check on Base, never the way in.
    if (deps.receipts !== undefined) {
        const receipts = deps.receipts;
        // The data route. `/r/<id>` is the page the buyer visits; the single-page app serves that and
        // fetches this. Sharing one path would mean the browser got JSON instead of the page.
        app.get("/receipt/:id", async (req: Request, res: Response) => {
            const raw: unknown = req.params.id;
            const id = typeof raw === "string" ? raw : "";
            const receipt = /^[A-Za-z0-9_-]{10,64}$/.test(id) ? await receipts.find(id) : null;
            if (receipt === null) {
                // one answer for a malformed id and an unknown one, so this cannot be probed
                return void res.status(404).json({ error: "no receipt with that link" });
            }
            const found = await briefById(receipt.briefId, receipt.source);
            if (found === null) {
                return void res.status(410).json({
                    error: "that brief is no longer on this server",
                    receipt: { transaction: receipt.transaction, at: receipt.at },
                });
            }
            res.json({
                receipt: {
                    transaction: receipt.transaction,
                    amountUsdcMinor: receipt.amountUsdcMinor,
                    at: receipt.at,
                    // null on receipts written before this was stored. Deliberately not filled in from
                    // config: this server's network today is not evidence of where an old sale settled.
                    network: receipt.network ?? null,
                },
                brief: found.brief,
                // Which of the companies named the agent could also buy. A fit is not an offer to trade.
                tradable: BASE_REGISTRY.map((r) => r.address),
                provider: found.provider,
                model: found.model,
            });
        });

        // ---- getting a lost receipt link back ----
        //
        // The id travels once, in the paid response. A buyer whose response was lost has paid and has
        // nothing; the wallet that paid is the one thing they can still prove. The nonce is single use
        // and short lived, so a captured signature cannot be replayed by whoever captured it.
        app.post("/receipt/nonce", slow("receipt-nonce"), async (req: Request, res: Response) => {
            const body = req.body as { address?: unknown } | undefined;
            if (typeof body?.address !== "string") {
                return void res.status(400).json({ error: "an address is required" });
            }
            const { nonce, issuedAt } = await sessions.issueNonce();
            let payload;
            try {
                payload = recoveryPayload({
                    address: body.address, nonce, issuedAt, chainId: config.approvalChainId,
                });
            } catch {
                return void res.status(400).json({ error: "that is not a valid address" });
            }
            res.json({
                ...payload,
                // issuedAt is a uint256 in the typed data, so it crosses the wire as a decimal string
                message: { ...payload.message, issuedAt: payload.message.issuedAt.toString() },
            });
        });

        app.post("/receipt/recover", slow("receipt-recover"), async (req: Request, res: Response) => {
            const body = req.body as { address?: unknown; nonce?: unknown; signature?: unknown } | undefined;
            if (typeof body?.address !== "string" || typeof body.nonce !== "string" || typeof body.signature !== "string") {
                return void res.status(400).json({ error: "address, nonce and signature are required" });
            }
            const issuedAt = await sessions.consumeNonce(body.nonce);
            if (issuedAt === null) {
                return void res.status(400).json({ error: "that request expired or was already used" });
            }
            const verdict = await verifyRecovery({
                address: body.address,
                signature: body.signature,
                nonce: body.nonce,
                issuedAt,
                chainId: config.approvalChainId,
            });
            if (!verdict.ok) return void res.status(401).json({ error: verdict.reason });

            const found = await receipts.forPayer(verdict.address);
            res.json({
                address: verdict.address,
                receipts: found.map((r) => ({
                    id: r.id,
                    url: `/r/${r.id}`,
                    briefId: r.briefId,
                    transaction: r.transaction,
                    amountUsdcMinor: r.amountUsdcMinor,
                    at: r.at,
                })),
            });
        });
    }

    // What the storefront can say without anyone paying: the shape of a brief, never its claims.
    app.get("/catalogue", async (_req: Request, res: Response) => {
        let latest: { id: string; createdAt: string; themes: string[]; sources: number; facts: number } | null = null;
        try {
            const saved = await newestBrief();
            latest = {
                id: saved.brief.id,
                createdAt: saved.brief.createdAt,
                themes: saved.brief.themes.map((t) => t.themeId),
                sources: saved.brief.sources.length,
                facts: saved.brief.themes.reduce((a, t) => a + t.claims.length, 0),
            };
        } catch {
            latest = null;
        }
        res.json({
            briefPriceUsd: config.priceUsd,
            researchPriceUsd: config.researchPriceUsd,
            network: config.network,
            asset: config.expectedAsset,
            payTo: config.payTo,
            /*
             * Public so the storefront can tell the owner apart from a buyer without being told a
             * secret. A page that shows the owner's own door needs to know whose door it is, and the
             * alternative is a link to the desk shown to everybody.
             *
             * Not a credential. This address is already visible on any chain it has signed on, and
             * holding it grants nothing: the desk needs a signature from the key behind it, which is
             * exactly what it needed before this line existed.
             */
            ownerAddress: config.ownerAddress,
            salesBooked: sales.length,
            revenueUsdcMinor: sales.reduce((a, s) => a + s.amountUsdcMinor, 0n).toString(),
            maxThemes: 3,
            latest,
        });
    });

    // ---- owner routes ----
    //
    // These read or decide what to do with money, so they are gated. The bearer token only proves the
    // caller holds a secret; it is not the owner's signature on a trade. Nothing here ever approves on the
    // owner's behalf: propose, approve and execute are three separate calls on purpose.

    // The mandate is the owner's own constraint set, not an investing feature, so these are mounted
    // whether or not an investing engine is wired in.
    {
        app.get("/mandate", owner, (_req: Request, res: Response) => {
            res.json(mandateView(mandates.current()));
        });

        app.get("/mandate/history", owner, (_req: Request, res: Response) => {
            res.json({
                chainVerified: mandates.verifyChain(),
                versions: mandates.history().map(mandateView),
            });
        });

        // The owner changes their own constraints here. The agent never calls this: a new version is only
        // ever created from the owner's request, and the response says what changed so a mistake is visible.
        app.post("/mandate", owner, async (req: Request, res: Response) => {
            const before = mandates.current();
            const parsed = parseTermsUpdate(req.body, before.terms);
            if (!parsed.ok) return void res.status(400).json({ error: "terms were not accepted", details: parsed.errors });
            try {
                const created = await deps.updateMandate?.(parsed.terms);
                if (created === undefined) {
                    return void res.status(409).json({ error: "this server cannot change the mandate" });
                }
                res.json({
                    ...mandateView(created),
                    changed: changedTerms(before.terms, created.terms),
                    note: "outstanding approvals are bound to the previous version and now need reapproval",
                });
            } catch (e) {
                res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
            }
        });

    }

    const engine = deps.engine;
    if (engine !== undefined) {
        app.get("/invest/ledger", owner, async (_req: Request, res: Response) => {
            // Asked, not recomputed: the execution status is the one thing that knows whether a real
            // swap would be sent, and two places deciding that is two places to disagree.
            const status = await deps.executionStatus?.();
            res.json({
                mode: engine.treasury.ledger.all()[0]?.mode ?? config.investMode,
                simulatedFills: status === undefined ? true : !status.willSendRealSwaps,
                balances: Object.fromEntries(
                    [...engine.treasury.ledger.balances()].map(([a, v]) => [a, v.toString()]),
                ),
                entries: engine.treasury.ledger.all().map((e) => ({
                    id: e.id, type: e.type, mode: e.mode, at: e.at,
                    memo: e.memo ?? null, briefId: e.briefId ?? null,
                    lines: e.lines.map((l) => ({ account: l.account, amount: l.amount.toString() })),
                })),
                reconcile: reconcileInternal(engine.treasury.ledger),
                // what stands between the books as they are and the smallest trade the mandate allows
                gap: gapView(engine.gap()),
            });
        });

        app.post("/invest/sync", owner, async (_req: Request, res: Response) => {
            const r = await engine.syncRevenue();
            res.json({
                sales: r.sales,
                unattributedSales: r.unattributedSales,
                briefsCosted: r.briefsCosted,
                unreadableBriefs: r.unreadableBriefs,
                revenueUsdcMinor: r.revenue.toString(),
                costsUsdcMinor: r.costs.toString(),
                investableUsdcMinor: r.investable.toString(),
                settled: r.settled.map((x) => ({ briefId: x.briefId, investableUsdcMinor: x.investable.toString() })),
                gap: gapView(r.gap),
                refusedSales: r.refusedSales,
                // swaps booked late, and any still missing from the books
                recovered: r.recovered,
                outstanding: r.outstanding,
            });
        });

        app.post("/invest/propose", owner, async (req: Request, res: Response) => {
            const asked: unknown = req.body?.id;
            if (asked !== undefined && (typeof asked !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(asked))) {
                // the id ends up in persisted ledger memos, so it is bounded rather than free text
                return void res.status(400).json({
                    error: "id must be 1 to 64 characters of letters, digits, dot, underscore or hyphen",
                });
            }
            const id = typeof asked === "string" ? asked : `p-${Date.now()}`;
            try {
                const r = await engine.propose(id);
                res.status(r.ok ? 200 : 409).json(r.ok ? { ...r.view, toSign: r.toSign, warnings: r.warnings } : { id, refused: r.reasons });
            } catch (e) {
                res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
            }
        });

        // The owner's EIP-712 signature over the payload /invest/propose returned. There is no unsigned
        // path: the bearer token decides who may reach this route, the signature authorizes the spend.
        app.post("/invest/approve", owner, async (req: Request, res: Response) => {
            const id: unknown = req.body?.id;
            const signature = req.body?.signature;
            if (typeof id !== "string" || id === "") return void res.status(400).json({ error: "id is required" });
            if (typeof signature !== "string" || signature === "") {
                return void res.status(400).json({ error: "signature is required; sign the toSign payload from /invest/propose" });
            }
            try {
                const r = await engine.approve(id, signature);
                res.status(r.ok ? 200 : 409).json(
                    r.ok ? { id, approved: true, expiresAt: r.expiresAt, signer: r.signer } : { id, refused: r.reasons },
                );
            } catch (e) {
                res.status(409).json({ error: e instanceof Error ? e.message : String(e) });
            }
        });

        /**
         * Proposes a sale: the mandate's exit rules, or exactly what the owner named.
         *
         * Separate from `/invest/propose` because what goes in is different, and identical after that.
         * The proposal it returns is approved and executed through the same two routes a buy uses, with
         * the same signature and the same drift gate, because selling is no less consequential.
         */
        app.post("/invest/exit", owner, async (req: Request, res: Response) => {
            const asked: unknown = req.body?.id;
            if (asked !== undefined && (typeof asked !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(asked))) {
                return void res.status(400).json({
                    error: "id must be 1 to 64 characters of letters, digits, dot, underscore or hyphen",
                });
            }
            const id = typeof asked === "string" ? asked : `x-${Date.now()}`;

            // What the owner asked to sell, if anything. Validated here rather than trusted: these are
            // token addresses and unit counts that end up in a signed proposal.
            const raw: unknown = req.body?.sell;
            let requested: { asset: string; units?: bigint }[] | undefined;
            if (raw !== undefined) {
                if (!Array.isArray(raw)) return void res.status(400).json({ error: "sell must be an array" });
                requested = [];
                for (const entry of raw as unknown[]) {
                    const row = entry as { asset?: unknown; units?: unknown };
                    if (typeof row?.asset !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(row.asset)) {
                        return void res.status(400).json({ error: "each sell entry needs a 20 byte token address" });
                    }
                    if (row.units !== undefined && (typeof row.units !== "string" || !/^[1-9]\d{0,77}$/.test(row.units))) {
                        return void res.status(400).json({
                            error: "units must be a positive decimal string of token minor units; omit it to sell the whole position",
                        });
                    }
                    requested.push({
                        asset: row.asset.toLowerCase(),
                        ...(typeof row.units === "string" && { units: BigInt(row.units) }),
                    });
                }
            }

            try {
                const r = await engine.exit(id, requested);
                res.status(r.ok ? 200 : 409).json(
                    r.ok
                        ? {
                            ...r.view, toSign: r.toSign, warnings: r.warnings,
                            selling: r.candidates.map(exitView), skipped: r.skipped, drift: driftView(r.drift),
                        }
                        : {
                            id, refused: r.reasons, skipped: r.skipped ?? [],
                            // Shown even on a refusal: "nothing to sell" and "everything is on target"
                            // are different answers and an owner needs to see which one this is.
                            ...(r.drift !== undefined && { drift: driftView(r.drift) }),
                        },
                );
            } catch (e) {
                res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
            }
        });

        /**
         * Where the themes sit against their targets, right now, proposing nothing.
         *
         * Separate from the exit route because an owner choosing a rebalance band needs the reading
         * before the mandate carries the rule, and `POST /invest/exit` refuses outright when no exit
         * rule is set. It costs one live sell quote per token held, so the desk asks for it rather
         * than fetching it on every visit.
         */
        app.get("/invest/drift", owner, async (_req: Request, res: Response) => {
            try {
                const drift = await engine.drift();
                res.json({
                    ...driftView(drift),
                    /** The rule this is measured against, or null when the mandate states none. */
                    bandBps: mandates.current().terms.rebalanceBandBps ?? null,
                    asOf: new Date().toISOString(),
                });
            } catch (e) {
                // A quote source that is down is not a fault in the books, and must not read as one.
                res.status(503).json({ error: e instanceof Error ? e.message : String(e) });
            }
        });

        /** What the agent holds, what it cost, and what selling it would realize. */
        app.get("/invest/holdings", owner, async (req: Request, res: Response) => {
            const symbols = new Map(BASE_REGISTRY.map((t) => [t.address.toLowerCase(), t.symbol]));
            // `?value=live` asks for a sell quote per token, which is why it is not the default.
            const live = req.query.value === "live";
            const valued = await engine.valueHoldings(live);
            const entries = engine.treasury.ledger.all();
            // The transactions that built or reduced each position, so each can be looked up onchain.
            const transactions = new Map<string, string[]>();
            for (const tx of entries) {
                if ((tx.type !== "PURCHASE_SETTLED" && tx.type !== "SALE_SETTLED") || tx.txHash === undefined) continue;
                const line = tx.lines.find((l) => l.account.startsWith("positions."));
                if (line === undefined) continue;
                const asset = line.account.slice("positions.".length).toLowerCase();
                const list = transactions.get(asset) ?? [];
                if (!list.includes(tx.txHash)) list.push(tx.txHash);
                transactions.set(asset, list);
            }
            // Everything the books know about, closed positions included. A position bought and sold is
            // part of what the agent did, and dropping it the moment it goes flat would make a round
            // trip that broke even disappear without trace.
            const positions = [...positionsFromLedger(engine.treasury.ledger.all())]
                .map(([asset, p]) => ({
                    asset,
                    symbol: symbols.get(asset) ?? null,
                    units: p.units.toString(),
                    costUsdcMinor: p.costUsdcIn.toString(),
                    realizedUsdcMinor: p.realizedUsdc.toString(),
                    buys: p.buys,
                    sells: p.sells,
                    // Said plainly rather than left to be worked out: a position with a cost and no
                    // recorded units cannot be sold, and that is not obvious from the numbers alone.
                    sellable: unsellable(p) === null,
                    why: unsellable(p),
                    // Can be sold, but its cost basis covers units nobody wrote down, so what a sale
                    // realizes is not a statement about the market. Said rather than left to be inferred.
                    caveat: partlyUnrecorded(p),
                    decimals: valued.get(asset)?.decimals ?? null,
                    transactions: transactions.get(asset) ?? [],
                    ...(live && {
                        valueUsdcMinor: valued.get(asset)?.valueUsdc?.toString() ?? null,
                        priceUsdcMinor: valued.get(asset)?.priceUsdc?.toString() ?? null,
                        ...(valued.get(asset)?.error !== undefined && { valueError: valued.get(asset)!.error }),
                    }),
                }));
            res.json({
                // Simulated fills hold no tokens; every surface showing these numbers has to say so.
                mode: entries[0]?.mode ?? config.investMode,
                simulated: !entries.some((t) => t.type === "PURCHASE_SETTLED" && t.txHash !== undefined),
                ...(live && { valuedAt: new Date().toISOString() }),
                positions,
                realizedUsdcMinor: (-engine.treasury.ledger.balance("pnl.realized")).toString(),
                exit: {
                    takeProfitBps: mandates.current().terms.takeProfitBps ?? null,
                    stopLossBps: mandates.current().terms.stopLossBps ?? null,
                    rebalanceBandBps: mandates.current().terms.rebalanceBandBps ?? null,
                },
            });
        });

        app.post("/invest/execute", owner, async (req: Request, res: Response) => {
            const id: unknown = req.body?.id;
            if (typeof id !== "string" || id === "") return void res.status(400).json({ error: "id is required" });
            try {
                const r = await engine.execute(id);
                res.status(r.ok ? 200 : 409).json(r.ok ? { id, ...r } : { id, stopped: r.reasons, outcome: r.outcome ?? null });
            } catch (e) {
                res.status(409).json({ error: e instanceof Error ? e.message : String(e) });
            }
        });

        // The brief the proposal was built from, so the desk can show the quote under each leg.
        // The owner must not have to pay their own paid route to see their own catalogue.
        app.get("/invest/brief", owner, async (_req: Request, res: Response) => {
            try {
                const saved = await newestBrief();
                res.json({
                    id: saved.brief.id,
                    createdAt: saved.brief.createdAt,
                    provider: saved.provider,
                    model: saved.model,
                    costUsdcMinor: saved.costUsdcMinor.toString(),
                    themes: saved.brief.themes,
                    sources: saved.brief.sources,
                });
            } catch (e) {
                res.status(404).json({ error: e instanceof Error ? e.message : String(e) });
            }
        });

        // The books against the chain. The internal checks prove the books agree with themselves.
        app.get("/invest/positions", owner, async (_req: Request, res: Response) => {
            if (deps.positions === undefined) {
                return void res.json({
                    checked: false,
                    why: "fills are simulated, so there is nothing onchain to compare them against",
                    positions: [],
                    issues: [],
                });
            }
            const r = await deps.positions();
            res.json({
                checked: true,
                ok: r.ok,
                positions: r.positions.map((p) => ({
                    asset: p.asset,
                    symbol: p.symbol,
                    bookedUnits: p.bookedUnits.toString(),
                    heldUnits: p.heldUnits.toString(),
                    differenceUnits: p.differenceUnits.toString(),
                    verdict: p.verdict,
                })),
                issues: r.issues,
            });
        });

        // What pressing execute would do, before it is pressed.
        app.get("/invest/execution", owner, async (_req: Request, res: Response) => {
            if (deps.executionStatus === undefined) {
                return void res.json({
                    willSendRealSwaps: false,
                    why: "this server was built without an executor, so fills are simulated",
                    unresolved: [],
                });
            }
            res.json(await deps.executionStatus());
        });

        app.get("/invest/proposals", owner, (_req: Request, res: Response) => {
            res.json({
                proposals: engine.ids().map((id) => {
                    try {
                        return engine.view(id);
                    } catch {
                        return { id, state: "unknown" };
                    }
                }),
            });
        });
    }

    /**
     * The last word on any request that threw.
     *
     * Express 5 forwards a rejected promise from an async handler here, which is the case that matters:
     * a database that goes away mid-request would otherwise answer with Express's default HTML error
     * page, carrying a stack trace that names paths and packages. The caller gets one sentence; the
     * detail goes to the logs, where it belongs.
     */
    app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
        log.error("request_failed", `unhandled error on ${req.method} ${req.path}`, {
            method: req.method,
            path: req.path,
            ...errorFields(err),
        });
        if (res.headersSent) return;
        res.status(500).json({ error: "the agent could not complete that request" });
    });

    return { app, treasury, sales, sessions };
}
