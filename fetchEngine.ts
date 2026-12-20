/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/*
 * ChatExporter's parallel history fetcher.
 *
 * Discord pages history 100 messages at a time, and each page's cursor comes from the
 * one before, so a single cursor is capped at 100 messages per round trip. This engine
 * cuts the snowflake range into "chains", each with its own cursor, and keeps several
 * requests in flight at once. Messages are still handed out in exact order.
 *
 * Idle workers take the earliest work first: an idle chain, or the second half of a busy
 * one. That keeps them close to the export frontier, so little sits buffered in memory.
 */

export const PAGE_SIZE = 100;

export interface RawMessage {
    id: string;
    [key: string]: any;
}

/** Discord answered 429. */
export class RateLimitError extends Error {
    constructor(public retryAfterMs: number, public global: boolean) {
        super(`Rate limited for ${retryAfterMs} ms${global ? " (global)" : ""}`);
        this.name = "RateLimitError";
    }
}

/** A network failure or a 5xx answer, worth trying again. */
export class TransientError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TransientError";
    }
}

export class CanceledError extends Error {
    constructor() {
        super("Export canceled");
        this.name = "CanceledError";
    }
}

/**
 * Fetch one page: up to 100 messages strictly after `afterId` (direction "asc") or strictly
 * before `beforeId` (direction "desc"), in any order. Throws RateLimitError on 429,
 * TransientError on network errors or 5xx, and anything else on a fatal failure.
 */
export type PageFetcher = (cursor: { after?: string; before?: string; }, signal: AbortSignal) => Promise<RawMessage[]>;

export interface EngineOptions {
    /** Exclusive lower bound of the id range. */
    afterId: bigint;
    /** Exclusive upper bound of the id range. */
    beforeId: bigint;
    /** Where to start cutting the range (the channel's own id: nothing older exists). */
    partitionFrom?: bigint;
    /** "asc" takes the oldest messages first, "desc" the newest; only matters with maxMessages. */
    direction?: "asc" | "desc";
    /** Requests in flight at most. */
    concurrency: number;
    /**
     * Requests per second to aim for at most. The rate starts at `startRate`, drops by a quarter
     * on every 429 and creeps back up while answers keep coming, so it settles just under
     * what Discord allows for the channel instead of bouncing off its limit.
     */
    maxRate?: number;
    startRate?: number;
    minRate?: number;
    /** Share one pacer between fetchers (a forum's threads), so together they keep to one rate. */
    pacer?: Pacer;
    /** Stop after this many accepted messages. */
    maxMessages?: number;
    /** Keep a message? Rejected ones don't count toward maxMessages. */
    filter?: (msg: RawMessage) => boolean;
    fetchPage: PageFetcher;
    /** Accepted messages in direction order, each call continuing where the last stopped. */
    onMessages: (batch: RawMessage[]) => void | Promise<void>;
    signal?: AbortSignal;
    /** Don't split a busy chain unless about this many messages are expected in its rest. */
    minSplitMessages?: number;
    /**
     * Messages that may wait in memory for earlier ones. Below this, workers keep going on the
     * chains they have (each new chain costs a partly wasted page where it meets the next);
     * at it, they only take work at the front of the export.
     */
    maxBuffered?: number;
    /** Attempts per page on transient errors. */
    maxAttempts?: number;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface EngineStats {
    requests: number;
    rateLimited: number;
    retries: number;
    accepted: number;
    /** Messages fetched but thrown away because they fell past their chain's end. */
    discarded: number;
    chains: number;
    /** 0..1, how much of the id range is covered. */
    fraction: number;
    concurrency: number;
    /** Requests per second the pacer allows right now. */
    rate: number;
    /** Most messages held in memory at once, waiting for earlier ones. */
    peakBuffered: number;
}

interface Chain {
    /** Exclusive, in key space: the next request continues after it. */
    cursor: bigint;
    /** Exclusive, in key space. */
    end: bigint;
    start: bigint;
    busy: boolean;
    done: boolean;
    buf: RawMessage[];
    /** Messages per key unit, from this chain's last full page. */
    density?: number;
}

const defaultSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new CanceledError());
    const t = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
    }, ms);
    const onAbort = () => {
        clearTimeout(t);
        reject(new CanceledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
});

type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

/**
 * Spaces requests out to a rate that adapts to Discord: a 429 cuts it by a quarter (once per
 * burst of 429s, not once per request in flight) and pauses everything for `retry_after`;
 * steady answers raise it again a little at a time, up to `maxRate`.
 */
export class Pacer {
    rate: number;
    private readonly maxRate: number;
    private readonly minRate: number;
    private nextSlot = 0;
    private pauseUntil = 0;
    private lastCut = 0;
    private streak = 0;

    constructor(o: { maxRate?: number; startRate?: number; minRate?: number; }) {
        this.maxRate = o.maxRate ?? Infinity;
        this.minRate = o.minRate ?? 1;
        this.rate = Math.min(o.startRate ?? this.maxRate, this.maxRate);
    }

    /** Wait for this request's turn. */
    async acquire(signal: AbortSignal, sleep: Sleep) {
        for (;;) {
            const now = Date.now();
            if (this.pauseUntil > now) {
                await sleep(this.pauseUntil - now, signal);
                continue;
            }
            if (!Number.isFinite(this.rate)) return;
            const slot = Math.max(now, this.nextSlot);
            this.nextSlot = slot + 1000 / this.rate;
            if (slot > now) await sleep(slot - now, signal);
            // A 429 during the wait moved the pause past this slot: wait for that too.
            if (this.pauseUntil <= Date.now()) return;
        }
    }

    rateLimited(sentAt: number, retryAfterMs: number) {
        this.streak = 0;
        this.pauseUntil = Math.max(this.pauseUntil, Date.now() + retryAfterMs + 50);
        this.nextSlot = Math.max(this.nextSlot, this.pauseUntil);
        if (Number.isFinite(this.rate) && sentAt >= this.lastCut) {
            this.rate = Math.max(this.minRate, this.rate * 0.75);
            this.lastCut = Date.now();
        }
    }

    succeeded() {
        if (++this.streak >= 8 && Number.isFinite(this.rate) && this.rate < this.maxRate) {
            this.rate = Math.min(this.maxRate, this.rate + this.maxRate / 40);
            this.streak = 0;
        }
    }
}

export class ParallelFetcher {
    private readonly dir: bigint;
    private readonly chains: Chain[] = [];
    private readonly ctrl = new AbortController();
    private readonly total: bigint;
    private pLo = 0n;
    private pHi = 0n;
    /** Waiting for the first page before cutting the range. */
    private probing = false;
    private readonly minSplit: number;
    private readonly maxAttempts: number;
    private readonly sleep: Sleep;
    private readonly pacer: Pacer;
    private inFlight = 0;
    private globalDensity?: number;
    private emitted = 0;
    /** Accepted messages not handed out yet. */
    private buffered = 0;
    /** No more requests: everything is fetched, the limit was reached, or it failed. */
    private finished = false;
    /** No more output: the limit was reached, or it failed. */
    private halted = false;
    private failure: unknown = null;
    private emitChain: Promise<void> = Promise.resolve();
    private wakers: (() => void)[] = [];
    readonly stats: EngineStats = { requests: 0, rateLimited: 0, retries: 0, accepted: 0, discarded: 0, chains: 0, fraction: 0, concurrency: 0, rate: 0, peakBuffered: 0 };

    constructor(private readonly o: EngineOptions) {
        this.dir = o.direction === "desc" ? -1n : 1n;
        this.minSplit = o.minSplitMessages ?? 800;
        this.maxAttempts = o.maxAttempts ?? 4;
        this.sleep = o.sleep ?? defaultSleep;
        this.pacer = o.pacer ?? new Pacer(o);
        this.stats.rate = this.pacer.rate;
        if (o.signal) {
            if (o.signal.aborted) this.ctrl.abort();
            else o.signal.addEventListener("abort", () => this.ctrl.abort(), { once: true });
        }

        // Key space: ascending ids for "asc", negated ids for "desc", so chains always move up.
        const from = this.dir > 0 ? o.afterId : -o.beforeId;
        const to = this.dir > 0 ? o.beforeId : -o.afterId;
        this.total = to - from > 0n ? to - from : 0n;
        if (this.total <= 1n) return;

        // Ids under the channel's own id can't exist: when cutting the range, that part
        // stays with the chain at its edge.
        this.pLo = from;
        this.pHi = to;
        if (o.partitionFrom !== undefined) {
            const edge = (o.partitionFrom - 1n) * this.dir;
            if (this.dir > 0 && edge > from && edge < to) this.pLo = edge;
            if (this.dir < 0 && edge < to && edge > from) this.pHi = edge;
        }
        // One chain until its first page is back: most channels and forum posts fit in one
        // page, and cutting the range before knowing would cost a request per chain.
        this.chains.push({ cursor: from, start: from, end: to, busy: false, done: false, buf: [] });
        this.probing = true;
        this.stats.chains = 1;
    }

    /** The first page came back full: cut the rest of the range evenly, one chain per worker. */
    private partition() {
        const c = this.chains[0];
        if (!c || c.done) return;
        const lo = c.cursor > this.pLo ? c.cursor : this.pLo;
        const hi = c.end < this.pHi ? c.end : this.pHi;
        const n = BigInt(Math.max(1, this.o.concurrency));
        const span = hi - lo;
        if (span <= n) return;
        const { end } = c;
        let prev = c.cursor;
        const added: Chain[] = [];
        for (let i = 1n; i <= n; i++) {
            const cut = i === n ? end : lo + span * i / n;
            if (cut <= prev + 1n) continue;
            if (prev === c.cursor) c.end = cut;
            else added.push({ cursor: prev, start: prev, end: cut, busy: false, done: false, buf: [] });
            prev = cut - 1n;
        }
        this.chains.splice(1, 0, ...added);
        this.stats.chains += added.length;
    }

    /** Fetch everything; resolves with the number of accepted messages. */
    async run(): Promise<number> {
        const workers = Array.from({ length: Math.max(1, this.o.concurrency) }, () => this.worker());
        await Promise.all(workers);
        await this.emitChain;
        if (this.failure) throw this.failure;
        if (this.o.signal?.aborted) throw new CanceledError();
        this.stats.fraction = 1;
        return this.emitted;
    }

    private key(id: string) {
        return BigInt(id) * this.dir;
    }

    private wake() {
        const w = this.wakers;
        this.wakers = [];
        for (const f of w) f();
    }

    private waitForChange() {
        return new Promise<void>(resolve => this.wakers.push(resolve));
    }

    private fail(err: unknown) {
        if (!this.failure) this.failure = err;
        this.finished = true;
        this.halted = true;
        this.ctrl.abort();
        this.wake();
    }

    private expectedIn(c: Chain, span: bigint) {
        const d = c.density ?? this.globalDensity;
        return d === undefined ? undefined : Number(span) * d;
    }

    /** The earliest work there is: an idle chain, or the far half of a busy one. */
    private pick(): Chain | null {
        if (this.probing) {
            const first = this.chains[0];
            return first && !first.busy && !first.done ? first : null;
        }
        const full = this.buffered >= (this.o.maxBuffered ?? 20_000);
        if (!full) {
            const idle = this.chains.find(c => !c.done && !c.busy);
            if (idle) return idle;
        }
        // Memory is full: only work at the front drains it, so stay within the stretch after
        // the front that holds about maxBuffered messages (or the first few chains, before
        // there's a density to measure that by).
        const front = this.chains.find(c => !c.done);
        const d0 = this.globalDensity;
        const windowEnd = full && front && d0 ? front.cursor + BigInt(Math.ceil((this.o.maxBuffered ?? 20_000) / d0)) : undefined;
        let seen = 0;
        for (let i = 0; i < this.chains.length; i++) {
            const c = this.chains[i];
            if (c.done) continue;
            if (full && (windowEnd !== undefined ? c.start > windowEnd : seen++ >= this.o.concurrency)) return null;
            if (!c.busy) return c;
            const rest = c.end - c.cursor;
            if (rest < 4n) continue;
            const expected = this.expectedIn(c, rest);
            // Unknown density: split only ranges longer than ten minutes.
            const worth = expected === undefined ? rest > (600_000n << 22n) : expected >= this.minSplit;
            if (!worth) continue;
            // Halve it; with memory full, cut just past the next few pages instead, so the new
            // chain is the next stretch of the front rather than something far ahead.
            let at = c.cursor + rest / 2n;
            const d = c.density ?? this.globalDensity;
            if (full && d) {
                const step = BigInt(Math.ceil(this.minSplit / 2 / d));
                if (step > 0n && step < rest / 2n) at = c.cursor + step;
            }
            const next: Chain = { cursor: at - 1n, start: at - 1n, end: c.end, busy: false, done: false, buf: [] };
            c.end = at;
            this.chains.splice(i + 1, 0, next);
            this.stats.chains++;
            return next;
        }
        return null;
    }

    private allDone() {
        return this.chains.every(c => c.done);
    }

    private async worker(): Promise<void> {
        const { signal } = this.ctrl;
        while (!this.finished) {
            if (signal.aborted) {
                if (!this.failure && this.o.signal?.aborted) this.fail(new CanceledError());
                return;
            }
            if (this.allDone()) {
                this.finished = true;
                this.wake();
                return;
            }
            const chain = this.inFlight < this.o.concurrency ? this.pick() : null;
            if (!chain) {
                await this.waitForChange();
                continue;
            }
            // Hold the chain (so no one else takes it) while waiting for a turn to send.
            chain.busy = true;
            try {
                await this.pacer.acquire(signal, this.sleep);
            } catch (e) {
                chain.busy = false;
                if (!(e instanceof CanceledError)) this.fail(e);
                else if (!this.failure && this.o.signal?.aborted) this.fail(e);
                this.wake();
                return;
            }
            if (this.finished || chain.done) {
                chain.busy = false;
                this.wake();
                continue;
            }
            this.inFlight++;
            this.stats.concurrency = Math.max(this.stats.concurrency, this.inFlight);
            try {
                await this.fetchChain(chain, signal);
            } catch (e) {
                if (e instanceof CanceledError || (e as any)?.name === "AbortError") {
                    if (!this.failure && this.o.signal?.aborted) this.fail(new CanceledError());
                    else if (!this.finished) this.fail(e);
                } else {
                    this.fail(e);
                }
            } finally {
                chain.busy = false;
                this.inFlight--;
                this.wake();
            }
        }
    }

    private async fetchChain(chain: Chain, signal: AbortSignal) {
        const k0 = chain.cursor;
        const cursorId = (k0 * this.dir).toString();
        const query = this.dir > 0 ? { after: cursorId } : { before: cursorId };
        let page: RawMessage[];
        for (let attempt = 1; ; attempt++) {
            this.stats.requests++;
            const sentAt = Date.now();
            try {
                page = await this.o.fetchPage(query, signal);
                break;
            } catch (e) {
                if (e instanceof RateLimitError) {
                    this.stats.rateLimited++;
                    // Every chain shares this channel's bucket: the pacer holds them all.
                    this.pacer.rateLimited(sentAt, e.retryAfterMs);
                    this.stats.rate = this.pacer.rate;
                    return;
                }
                if (e instanceof TransientError && attempt < this.maxAttempts) {
                    this.stats.retries++;
                    await this.sleep(250 * 2 ** attempt, signal);
                    continue;
                }
                throw e;
            }
        }
        if (this.finished) return;

        this.pacer.succeeded();
        this.stats.rate = this.pacer.rate;

        const msgs = page.map(m => ({ m, k: this.key(m.id) })).filter(x => x.k > k0);
        msgs.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
        const full = page.length >= PAGE_SIZE;

        if (full && msgs.length) {
            const d = msgs.length / Math.max(1, Number(msgs[msgs.length - 1].k - k0));
            chain.density = d;
            this.globalDensity = this.globalDensity === undefined ? d : this.globalDensity * 0.8 + d * 0.2;
        }

        this.merge(k0, msgs, full);
        if (this.probing) {
            this.probing = false;
            if (full) this.partition();
        }
        this.queueEmit();
    }

    /**
     * A page holds every message after `k0`, up to 100 (all of them when it isn't full), so it
     * continues every chain it reaches, not only the one that asked: what runs past a chain's
     * end is the start of the next one. Messages a chain already has are skipped.
     */
    private merge(k0: bigint, msgs: { m: RawMessage; k: bigint; }[], full: boolean) {
        let i = 0;
        for (let ci = 0; ci < this.chains.length; ci++) {
            const c = this.chains[ci];
            if (c.end <= k0 + 1n) continue;
            if (c.cursor < k0) break;
            // Already known: before this chain's cursor, or the whole of a finished chain.
            const known = c.done ? c.end - 1n : c.cursor;
            while (i < msgs.length && msgs[i].k <= known) {
                i++;
                this.stats.discarded++;
            }
            while (!c.done && i < msgs.length && msgs[i].k < c.end) {
                c.buf.push(msgs[i].m);
                c.cursor = msgs[i].k;
                i++;
                this.stats.accepted++;
                if (++this.buffered > this.stats.peakBuffered) this.stats.peakBuffered = this.buffered;
            }
            if (i < msgs.length) {
                c.done = true;
                continue;
            }
            if (!full) {
                // Nothing exists past this page: this chain and every later one are complete.
                for (let j = ci; j < this.chains.length; j++) this.chains[j].done = true;
            }
            break;
        }
        this.stats.discarded += msgs.length - i;
    }

    private queueEmit() {
        this.emitChain = this.emitChain.then(() => this.emit()).catch(e => this.fail(e));
    }

    private async emit() {
        while (this.chains.length && !this.halted) {
            const head = this.chains[0];
            if (head.buf.length) {
                let batch = head.buf;
                head.buf = [];
                this.buffered -= batch.length;
                if (this.o.filter) batch = batch.filter(this.o.filter);
                const max = this.o.maxMessages ?? Infinity;
                if (this.emitted + batch.length >= max) {
                    batch = batch.slice(0, max - this.emitted);
                    this.emitted += batch.length;
                    if (batch.length) await this.o.onMessages(batch);
                    this.finished = true;
                    this.halted = true;
                    this.ctrl.abort();
                    this.wake();
                    return;
                }
                this.emitted += batch.length;
                if (batch.length) await this.o.onMessages(batch);
            }
            if (head.done && !head.buf.length) this.chains.shift();
            else break;
        }
        this.updateFraction();
    }

    private updateFraction() {
        if (this.total === 0n) return;
        let rest = 0n;
        for (const c of this.chains) if (!c.done) rest += c.end - c.cursor;
        this.stats.fraction = Math.min(1, Math.max(0, 1 - Number(rest) / Number(this.total)));
    }
}

const DISCORD_EPOCH = 1420070400000n;

export function snowflakeFromMs(ms: number): bigint {
    return (BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n;
}
