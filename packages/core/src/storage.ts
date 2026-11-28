import { Ledger, type LedgerTx } from "./ledger";
import type { MandateTerms, MandateVersion } from "./mandate";
import { restoreMandateStore, MandateStore } from "./mandate";

/**
 * Where the books live.
 *
 * The agent's guarantees are about behaviour, not about files: append only, idempotent by key,
 * chronological, exact integers, and a hash chain that detects tampering. A port lets those guarantees
 * be met by a directory of JSONL on a disk or by a database, and keeps the domain ignorant of which.
 *
 * Everything is async because a database is. A file-backed implementation simply resolves immediately.
 */

export interface LedgerSource {
    /** Every entry ever written, oldest first. */
    load(): Promise<LedgerTx[]>;
}

export interface LedgerSink {
    /**
     * Appends entries in order.
     *
     * Must be idempotent on entry id: a retry after a partial write has to be safe, because the
     * alternative is a ledger that counts a settlement twice.
     */
    append(txs: readonly LedgerTx[]): Promise<void>;
}

export type LedgerStore = LedgerSource & LedgerSink;

/**
 * The owner's mandate history.
 *
 * Sync or async: the file-backed store is synchronous because loading the mandate has to happen before
 * the server will start at all, and a database is not. Callers await either way.
 */
export interface MandateBackend {
    /** Stored versions in order. Empty means no mandate has been set yet. */
    load(): MandateVersion[] | Promise<MandateVersion[]>;
    append(version: MandateVersion): void | Promise<void>;
}

/**
 * A ledger rebuilt from storage, with its dedup index and balances restored.
 *
 * Replaying is what restores the idempotency keys, and the restored keys are what stop a settlement
 * booking twice after a restart.
 */
export async function openLedger(source: LedgerSource): Promise<Ledger> {
    return Ledger.replay(await source.load());
}

/** The owner's mandate history, with its hash chain verified, or null when nothing is stored. */
export async function openMandateStore(backend: MandateBackend): Promise<MandateStore | null> {
    const versions = await backend.load();
    if (versions.length === 0) return null;
    return restoreMandateStore(versions);
}

/**
 * The stored mandate, or a first version created from `initial` when storage holds none.
 *
 * A stored mandate is authoritative: the terms in code only ever create version 1. A later deployment
 * shipping different defaults must not quietly reset what the owner set, so `created` says which
 * happened and nothing is written when a mandate already exists.
 */
export async function openMandateFrom(
    backend: MandateBackend,
    initial: MandateTerms,
    at: Date = new Date(),
): Promise<{ mandates: MandateStore; created: boolean }> {
    const existing = await openMandateStore(backend);
    if (existing !== null) return { mandates: existing, created: false };
    const mandates = new MandateStore();
    await backend.append(mandates.create(initial, at));
    return { mandates, created: true };
}

/**
 * Storage already holds a different entry at an id this ledger assigned.
 *
 * Ids are assigned in memory, so two processes that read the same book both hand out the next one. The
 * write that lands second must not be skipped as if it were a retry of the first: that is how a sale
 * vanished from the books without a single error. Storage throws this instead, and writes nothing.
 */
export class LedgerConflictError extends Error {
    constructor(readonly book: string, readonly ids: readonly number[]) {
        super(
            `${book}: another process already wrote entries ${ids.join(", ")}; ` +
            "nothing was written, and the books have to be read again before this is retried",
        );
        this.name = "LedgerConflictError";
    }
}

/**
 * Writes entries that record facts (a settled sale) even when another process wrote to the book first.
 *
 * Only for facts. A sale happened onchain whatever else is in the book, so on a conflict its entry is
 * replayed on top of what storage now holds and written again, skipping any whose idempotency key is
 * already stored. An entry that came from a decision (a purchase, a cost booked against a balance) was
 * made against the balances this process had read, and must not be moved onto a book it never saw.
 *
 * Returns the id of the last entry of this ledger now known to be stored, in this ledger's own
 * numbering, so the caller's cursor keeps working against the ledger it holds.
 */
export async function appendFacts(
    ledger: Ledger,
    store: LedgerSource & LedgerSink,
    lastPersistedId: number,
    attempts = 3,
): Promise<number> {
    const pending = ledger.all().filter((t) => t.id > lastPersistedId);
    if (pending.length === 0) return lastPersistedId;
    const cursor = pending[pending.length - 1]!.id;
    try {
        await store.append(pending);
        return cursor;
    } catch (e) {
        if (!(e instanceof LedgerConflictError)) throw e;
    }
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
        const stored = await store.load();
        const keys = new Set(stored.map((t) => t.idempotencyKey).filter((k) => k !== undefined));
        const missing = pending.filter((t) => t.idempotencyKey === undefined || !keys.has(t.idempotencyKey));
        if (missing.length === 0) return cursor;
        // replay numbers the entries from 1, so the missing ones land straight after what is stored
        const rebased = Ledger.replay([...stored, ...missing]);
        try {
            await store.append(rebased.all().slice(stored.length));
            return cursor;
        } catch (e) {
            if (!(e instanceof LedgerConflictError)) throw e;
            last = e;
        }
    }
    throw last;
}

/**
 * Appends whatever a ledger holds that storage has not seen, and returns the new high-water mark.
 *
 * Entry ids run from 1 in order, so the id doubles as the cursor and no separate bookkeeping is needed.
 */
export async function flushNewEntries(
    ledger: Ledger,
    sink: LedgerSink,
    lastPersistedId: number,
): Promise<number> {
    const pending = ledger.all().filter((t) => t.id > lastPersistedId);
    if (pending.length === 0) return lastPersistedId;
    await sink.append(pending);
    return pending[pending.length - 1]!.id;
}
