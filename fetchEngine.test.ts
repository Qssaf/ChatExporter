/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// @ts-nocheck -- run by Bun (`bun test fetchEngine.test.ts`), whose "bun:test" types Vencord's
// typecheck doesn't have when this folder sits in src/userplugins.

// A simulated channel that answers like Discord's GET /channels/{id}/messages (pages of the
// 100 closest messages, newest first, 429s with retry_after), so the real engine's ordering,
// splitting, pacing and limits are checked without a network.
import { describe, expect, test } from "bun:test";

import { CanceledError, PAGE_SIZE, ParallelFetcher, RateLimitError, RawMessage, snowflakeFromMs, TransientError } from "./fetchEngine";

function rng(seed: number) {
    return () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
    };
}

/** Bursty history: quiet years, then dense bursts, like most real channels. */
function makeChannel(count: number, seed = 1, burstFrac = 0.85) {
    const r = rng(seed);
    const created = Date.UTC(2021, 0, 1);
    const now = Date.UTC(2026, 11, 1);
    const ids = new Set<bigint>();
    const bursts = Array.from({ length: 12 }, () => created + r() * (now - created));
    while (ids.size < count) {
        const t = r() >= burstFrac
            ? created + r() * (now - created)
            : bursts[Math.floor(r() * bursts.length)] + r() * 3 * 86400_000;
        if (t >= now) continue;
        ids.add(snowflakeFromMs(t) | BigInt(Math.floor(r() * 4096)));
    }
    const sorted = [...ids].sort((a, b) => (a < b ? -1 : 1));
    const channelId = snowflakeFromMs(created);
    return { channelId, sorted, end: snowflakeFromMs(now) + 1n };
}

interface ServerOpts {
    latency?: () => number;
    /** Requests allowed per window before 429s; undefined means no limit. */
    perWindow?: number;
    windowMs?: number;
    transientEvery?: number;
    /** A token bucket like Discord's shared per-channel limit: burst size and refill per second. */
    bucket?: { capacity: number; perSec: number; };
}

function fakeServer(sorted: bigint[], opts: ServerOpts = {}) {
    let windowStart = Date.now();
    let inWindow = 0;
    let n = 0;
    let tokens = opts.bucket?.capacity ?? 0;
    let refilledAt = Date.now();
    const log = { requests: 0, limited: 0 };
    const fetchPage = async (q: { after?: string; before?: string; }, signal: AbortSignal): Promise<RawMessage[]> => {
        log.requests++;
        n++;
        if (opts.bucket) {
            const now = Date.now();
            tokens = Math.min(opts.bucket.capacity, tokens + (now - refilledAt) / 1000 * opts.bucket.perSec);
            refilledAt = now;
            if (tokens < 1) {
                log.limited++;
                throw new RateLimitError(Math.ceil((1 - tokens) / opts.bucket.perSec * 1000), false);
            }
            tokens -= 1;
        }
        if (opts.perWindow !== undefined) {
            const now = Date.now();
            if (now - windowStart >= (opts.windowMs ?? 1000)) {
                windowStart = now;
                inWindow = 0;
            }
            if (++inWindow > opts.perWindow) {
                log.limited++;
                throw new RateLimitError(Math.max(1, (opts.windowMs ?? 1000) - (now - windowStart)), false);
            }
        }
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, opts.latency?.() ?? 0);
            signal.addEventListener("abort", () => {
                clearTimeout(t);
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            }, { once: true });
        });
        if (opts.transientEvery && n % opts.transientEvery === 0) throw new TransientError("HTTP 502");
        let page: bigint[];
        if (q.after !== undefined) {
            const a = BigInt(q.after);
            const i = lowerBound(sorted, a + 1n);
            page = sorted.slice(i, i + PAGE_SIZE);
        } else {
            const b = BigInt(q.before!);
            const i = lowerBound(sorted, b);
            page = sorted.slice(Math.max(0, i - PAGE_SIZE), i);
        }
        return page.reverse().map(id => ({ id: id.toString(), bot: id % 7n === 0n }));
    };
    return { fetchPage, log };
}

function lowerBound(arr: bigint[], x: bigint) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] < x) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

const fastSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new CanceledError());
    const t = setTimeout(resolve, Math.min(ms, 5));
    signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new CanceledError());
    }, { once: true });
});

// Waits for real: pacing and retry_after only work if sleeps last as long as asked.
const realSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new CanceledError());
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new CanceledError());
    }, { once: true });
});

async function collect(opts: Partial<ConstructorParameters<typeof ParallelFetcher>[0]> & { fetchPage: any; afterId: bigint; beforeId: bigint; }) {
    const out: string[] = [];
    const f = new ParallelFetcher({ concurrency: 12, sleep: fastSleep, onMessages: b => { out.push(...b.map(m => m.id)); }, ...opts });
    const n = await f.run();
    return { out, n, stats: f.stats };
}

describe("ParallelFetcher", () => {
    const ch = makeChannel(25_000);

    test("returns every message once, in ascending order", async () => {
        const { fetchPage } = fakeServer(ch.sorted, { latency: () => 1 });
        const { out, n } = await collect({ fetchPage, afterId: 0n, beforeId: ch.end, partitionFrom: ch.channelId });
        expect(n).toBe(ch.sorted.length);
        expect(out).toEqual(ch.sorted.map(String));
    });

    test("matches a single sequential cursor on a bounded range", async () => {
        const a = ch.sorted[3000] - 1n, b = ch.sorted[17000];
        const { fetchPage } = fakeServer(ch.sorted, { latency: () => 1 });
        const par = await collect({ fetchPage, afterId: a, beforeId: b, partitionFrom: ch.channelId });
        const seq = await collect({ fetchPage, afterId: a, beforeId: b, concurrency: 1 });
        expect(par.out).toEqual(seq.out);
        expect(par.out.length).toBe(14000);
    });

    test("desc with a limit takes the newest N, newest first", async () => {
        const { fetchPage } = fakeServer(ch.sorted, { latency: () => 1 });
        const { out } = await collect({ fetchPage, afterId: 0n, beforeId: ch.end, direction: "desc", maxMessages: 1234 });
        expect(out).toEqual(ch.sorted.slice(-1234).reverse().map(String));
    });

    test("asc with a limit and a filter counts only kept messages", async () => {
        const { fetchPage } = fakeServer(ch.sorted, { latency: () => 1 });
        const keep = (m: RawMessage) => !m.bot;
        const { out } = await collect({ fetchPage, afterId: 0n, beforeId: ch.end, partitionFrom: ch.channelId, maxMessages: 5000, filter: keep });
        const expected = ch.sorted.filter(id => id % 7n !== 0n).slice(0, 5000).map(String);
        expect(out).toEqual(expected);
    });

    test("survives 429s and transient errors without losing or repeating anything", async () => {
        const { fetchPage, log } = fakeServer(ch.sorted, { latency: () => 2, perWindow: 6, windowMs: 40, transientEvery: 37 });
        const { out, stats } = await collect({ fetchPage, afterId: 0n, beforeId: ch.end, partitionFrom: ch.channelId });
        expect(out).toEqual(ch.sorted.map(String));
        expect(log.limited).toBeGreaterThan(0);
        expect(stats.rateLimited).toBe(log.limited);
        expect(stats.retries).toBeGreaterThan(0);
    }, 30_000);

    test("a fatal error fails the run instead of returning a partial export", async () => {
        let calls = 0;
        const { fetchPage: inner } = fakeServer(ch.sorted, { latency: () => 1 });
        const fetchPage = (q: any, s: AbortSignal) => (++calls === 30 ? Promise.reject(new Error("HTTP 403: Forbidden")) : inner(q, s));
        await expect(collect({ fetchPage, afterId: 0n, beforeId: ch.end, partitionFrom: ch.channelId })).rejects.toThrow("HTTP 403");
    });

    test("cancel stops the run with CanceledError", async () => {
        const ctrl = new AbortController();
        const { fetchPage } = fakeServer(ch.sorted, { latency: () => 5 });
        setTimeout(() => ctrl.abort(), 30);
        await expect(collect({ fetchPage, afterId: 0n, beforeId: ch.end, signal: ctrl.signal })).rejects.toBeInstanceOf(CanceledError);
    });

    test("memory stays bounded by maxBuffered, however big the channel", async () => {
        const peaks: number[] = [];
        for (const data of [ch, makeChannel(120_000, 5)]) {
            const { fetchPage } = fakeServer(data.sorted, { latency: () => 1 });
            const { out, stats } = await collect({ fetchPage, afterId: 0n, beforeId: data.end, partitionFrom: data.channelId, maxBuffered: 2000 });
            expect(out).toEqual(data.sorted.map(String));
            console.log(`${data.sorted.length} messages: peak ${stats.peakBuffered} buffered`);
            peaks.push(stats.peakBuffered);
        }
        // Pages already in flight when the cap is reached still land, so some overshoot is
        // expected; what matters is that it doesn't grow with the channel (5x more messages).
        for (const p of peaks) expect(p).toBeLessThanOrEqual(2000 * 4);
        expect(peaks[1]).toBeLessThanOrEqual(peaks[0] * 1.5);
    }, 30_000);

    test("a channel that fits in one page costs one request, at any concurrency", async () => {
        const small = makeChannel(30, 4);
        for (const concurrency of [4, 12]) {
            const { fetchPage, log } = fakeServer(small.sorted, { latency: () => 50 });
            const { out } = await collect({ fetchPage, afterId: 0n, beforeId: small.end, partitionFrom: small.channelId, concurrency, sleep: realSleep });
            expect(out).toEqual(small.sorted.map(String));
            expect(log.requests).toBe(1);
        }
    });

    test("empty and tiny ranges", async () => {
        const { fetchPage } = fakeServer(ch.sorted, { latency: () => 1 });
        expect((await collect({ fetchPage, afterId: 5n, beforeId: 6n })).n).toBe(0);
        const empty = await collect({ fetchPage: fakeServer([]).fetchPage, afterId: 0n, beforeId: ch.end });
        expect(empty.n).toBe(0);
        const one = await collect({ fetchPage, afterId: ch.sorted[10] - 1n, beforeId: ch.sorted[10] + 1n });
        expect(one.out).toEqual([ch.sorted[10].toString()]);
    });

    // Time below runs 20x faster than live: ~1 s per page as measured becomes 50 ms, and
    // rates are multiplied by 20.
    const SCALE = 20;

    for (const [shape, data, minRate, maxWaste] of [
        // One cursor does ~100 msg/s here (a page per second); 12 workers should do 8x that.
        ["steady", makeChannel(25_000, 2, 0), 800, 1.15],
        ["bursty", ch, 650, 1.5],
    ] as const) {
        test(`12 workers at Discord-like latency, no limit: ${shape} channel`, async () => {
            const r = rng(7);
            const { fetchPage, log } = fakeServer(data.sorted, { latency: () => 40 + r() * 20 });
            const t0 = performance.now();
            const { n, stats } = await collect({ fetchPage, afterId: 0n, beforeId: data.end, partitionFrom: data.channelId, maxRate: 12 * SCALE, startRate: 12 * SCALE });
            const secs = (performance.now() - t0) / 1000 * SCALE;
            const ideal = Math.ceil(n / PAGE_SIZE);
            console.log(`${shape}: ${Math.round(n / secs)} msg/s, ${log.requests} requests for ${ideal} ideal pages, ${stats.chains} chains`);
            expect(n).toBe(data.sorted.length);
            expect(n / secs).toBeGreaterThan(minRate);
            expect(log.requests).toBeLessThan(ideal * maxWaste);
        });
    }

    test("the pacer settles under a token-bucket limit instead of bouncing off it", async () => {
        // Live: about 6 pages/s sustained on one channel, bursts of ~30.
        const r = rng(11);
        const { fetchPage, log } = fakeServer(ch.sorted, { latency: () => 40 + r() * 20, bucket: { capacity: 30, perSec: 6 * SCALE } });
        const t0 = performance.now();
        const { out, stats } = await collect({ fetchPage, afterId: 0n, beforeId: ch.end, partitionFrom: ch.channelId, maxRate: 12 * SCALE, startRate: 8 * SCALE, minRate: 1 * SCALE, sleep: realSleep });
        const secs = (performance.now() - t0) / 1000 * SCALE;
        console.log(`bucket 6/s: ${Math.round(out.length / secs)} msg/s, ${log.requests} requests, ${log.limited} 429s, final rate ${(stats.rate / SCALE).toFixed(2)}/s`);
        expect(out).toEqual(ch.sorted.map(String));
        expect(log.limited / log.requests).toBeLessThan(0.1);
        expect(out.length / secs).toBeGreaterThan(450);
    });
});
