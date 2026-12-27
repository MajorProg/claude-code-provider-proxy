/**
 * postJson timeout / abort / retry tests (Task 15). Uses a stubbed global fetch
 * so it is fully hermetic (no network).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  backoffCeilingMs,
  backoffDelay,
  parseRetryAfter,
  postJson,
  preconnectOrigin,
  readWithIdleTimeout,
  UpstreamRequestError,
} from "../src/http/upstream.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function jsonResponse(status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ ok: status < 400 }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("postJson", () => {
  test("returns a non-transient response without retrying", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonResponse(200);
    }) as unknown as typeof fetch;
    const res = await postJson("https://x.test/api", {}, "{}");
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("retries a transient status then succeeds", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls < 2 ? jsonResponse(503) : jsonResponse(200);
    }) as unknown as typeof fetch;
    const res = await postJson("https://x.test/api", {}, "{}", { maxRetries: 2 });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
  });

  test("PC2: retryTransientStatus:false returns a transient status WITHOUT replaying the body", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonResponse(503);
    }) as unknown as typeof fetch;
    const res = await postJson("https://x.test/stream", {}, "{}", {
      maxRetries: 2,
      retryTransientStatus: false,
    });
    // The transient 503 is returned as-is; the body was NOT re-sent.
    expect(res.status).toBe(503);
    expect(calls).toBe(1);
  });

  test("PC2: retryTransientStatus:false does NOT replay the body on a pre-header connection error", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    // Default retryConnectionErrors is tied to retryTransientStatus: a message
    // body is never replayed on a connection reset/timeout either (the upstream
    // may have received and billed the generation before headers were lost).
    const err = await postJson("https://x.test/stream", {}, "{}", {
      maxRetries: 2,
      retryTransientStatus: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamRequestError);
    expect((err as UpstreamRequestError).attempts).toBe(1);
    expect(calls).toBe(1);
  });

  test("retryConnectionErrors:true opts in to retrying pre-header connection errors", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls < 2) throw new Error("ECONNRESET");
      return jsonResponse(200);
    }) as unknown as typeof fetch;
    const res = await postJson("https://x.test/stream", {}, "{}", {
      maxRetries: 2,
      retryTransientStatus: false,
      retryConnectionErrors: true,
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
  });

  test("times out a stalled upstream (per-attempt AbortController)", async () => {
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      // Resolve/reject deterministically on abort so no promise is left pending
      // across suites (avoids late unhandled rejections attributed elsewhere).
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
          once: true,
        });
      });
    }) as unknown as typeof fetch;
    await expect(
      postJson("https://x.test/slow", {}, "{}", { maxRetries: 0, timeoutMs: 30 }),
    ).rejects.toThrow(/after 1 attempts/);
  });

  test("aborts immediately when the caller signal is already aborted", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonResponse(200);
    }) as unknown as typeof fetch;
    const ac = new AbortController();
    ac.abort(new Error("client gone"));
    await expect(postJson("https://x.test/api", {}, "{}", { signal: ac.signal })).rejects.toThrow(
      "client gone",
    );
    expect(calls).toBe(0);
  });

  test("a non-Error abort reason still produces a clean abort error", async () => {
    const ac = new AbortController();
    ac.abort("plain-string-reason");
    await expect(postJson("https://x.test/api", {}, "{}", { signal: ac.signal })).rejects.toThrow(
      "Request aborted by client",
    );
  });
  test("PC3: honors a Retry-After header (delta-seconds) on a transient status then succeeds", async () => {
    let calls = 0;
    const start = Date.now();
    globalThis.fetch = (async () => {
      calls++;
      // Retry-After: 0 => retry immediately (no wall-clock delay), still retried.
      return calls < 2 ? jsonResponse(429, { "retry-after": "0" }) : jsonResponse(200);
    }) as unknown as typeof fetch;
    const res = await postJson("https://x.test/api", {}, "{}", { maxRetries: 2 });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    // Retry-After:0 must not add a long backoff delay.
    expect(Date.now() - start).toBeLessThan(500);
  });

  test("retryRateLimit:false returns a 429 WITHOUT retrying (failover engine owns it)", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonResponse(429);
    }) as unknown as typeof fetch;
    const res = await postJson("https://x.test/api", {}, "{}", {
      maxRetries: 2,
      retryRateLimit: false,
    });
    // One fetch only — re-sending the same body on the same throttled key
    // would just hammer the rate limiter.
    expect(res.status).toBe(429);
    expect(calls).toBe(1);
  });

  test("retryRateLimit:false still retries a transient 5xx", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls < 2 ? jsonResponse(503) : jsonResponse(200);
    }) as unknown as typeof fetch;
    const res = await postJson("https://x.test/api", {}, "{}", {
      maxRetries: 2,
      retryRateLimit: false,
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
  });

  test("aborting during a Retry-After sleep rejects promptly (no 30s hang)", async () => {
    const ac = new AbortController();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      const stream = new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          // Abort on the next macrotask, while postJson is inside the
          // Retry-After sleep.
          setTimeout(() => ac.abort(new Error("client went away")), 0);
        },
      });
      return new Response(stream, { status: 429, headers: { "retry-after": "30" } });
    }) as unknown as typeof fetch;
    const pending = postJson("https://x.test/api", {}, "{}", {
      signal: ac.signal,
      maxRetries: 2,
    });
    const outcome = await Promise.race([
      pending.then(
        () => "resolved",
        (err: unknown) => err,
      ),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 300)),
    ]);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe("client went away");
    expect(calls).toBe(1);
  });

  test("aborting after headers aborts the upstream response body (listener handed off)", async () => {
    let upstreamError: ((err: unknown) => void) | undefined;
    let fetchSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          upstreamError = (err) => controller.error(err);
        },
      });
      return new Response(stream, { status: 200, headers: { "x-upstream": "yes" } });
    }) as unknown as typeof fetch;
    const ac = new AbortController();
    const res = await postJson("https://x.test/stream", {}, "{}", { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-upstream")).toBe("yes");
    expect(fetchSignal?.aborted).toBe(false);
    // Mirror real fetch: aborting the fetch signal errors the response body.
    fetchSignal?.addEventListener("abort", () => upstreamError?.(new Error("aborted by client")));
    const reader = res.body?.getReader();
    ac.abort(new Error("client gone"));
    expect(fetchSignal?.aborted).toBe(true);
    await expect(reader?.read()).rejects.toThrow(/aborted by client/);
  });

  test("reads a body through the abort-cleanup wrapper and removes the listener on completion", async () => {
    globalThis.fetch = (async () =>
      new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch;
    const ac = new AbortController();
    const res = await postJson("https://x.test/api", {}, "{}", { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(await res.text()).toBe("ok");
    // Aborting after the body completed is a harmless no-op (listener removed).
    expect(() => ac.abort()).not.toThrow();
  });

  test("a null-body response with a signal resolves without wrapping and cleans up", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const ac = new AbortController();
    const res = await postJson("https://x.test/api", {}, "{}", { signal: ac.signal });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    ac.abort();
  });

  test("cancelling the response body releases the upstream reader (resolving and rejecting)", async () => {
    let cancelledResolve = false;
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          cancelledResolve = true;
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;
    const ac = new AbortController();
    const res1 = await postJson("https://x.test/api", {}, "{}", { signal: ac.signal });
    await res1.body?.cancel();
    expect(cancelledResolve).toBe(true);

    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          return Promise.reject(new Error("upstream cancel failed"));
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;
    const res2 = await postJson("https://x.test/api", {}, "{}", { signal: ac.signal });
    // A rejecting upstream cancel must not reject the client cancel.
    await expect(res2.body?.cancel()).resolves.toBeUndefined();
  });
});

describe("parseRetryAfter (PC3)", () => {
  test("parses delta-seconds into ms", () => {
    expect(parseRetryAfter("120")).toBe(120_000);
    expect(parseRetryAfter("0")).toBe(0);
  });

  test("parses an HTTP-date relative to now", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const future = new Date(now + 30_000).toUTCString();
    expect(parseRetryAfter(future, now)).toBe(30_000);
  });

  test("clamps a past HTTP-date to 0", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const past = new Date(now - 60_000).toUTCString();
    expect(parseRetryAfter(past, now)).toBe(0);
  });

  test("returns undefined for absent / empty / malformed values", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter("  ")).toBeUndefined();
    expect(parseRetryAfter("not-a-date")).toBeUndefined();
  });
});

describe("backoff (PC4 exponential + full jitter)", () => {
  test("ceiling doubles per attempt then caps at 10s", () => {
    expect(backoffCeilingMs(0)).toBe(150);
    expect(backoffCeilingMs(1)).toBe(300);
    expect(backoffCeilingMs(2)).toBe(600);
    // 150·2^7 = 19200 -> capped to 10000.
    expect(backoffCeilingMs(7)).toBe(10_000);
    expect(backoffCeilingMs(20)).toBe(10_000);
  });

  test("full jitter keeps every sample within [0, ceiling)", () => {
    for (const attempt of [0, 1, 2, 5, 10]) {
      const ceiling = backoffCeilingMs(attempt);
      for (let i = 0; i < 200; i++) {
        const d = backoffDelay(attempt);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThan(ceiling);
      }
    }
  });
});

describe("preconnectOrigin (PC5 connection warming)", () => {
  test("normalizes to the origin and calls the preconnect fn", () => {
    const seen: string[] = [];
    preconnectOrigin("https://bedrock-runtime.us-east-1.amazonaws.com/model/x/converse", (u) =>
      seen.push(u),
    );
    expect(seen).toEqual(["https://bedrock-runtime.us-east-1.amazonaws.com"]);
  });

  test("is a no-op when no preconnect fn is available (non-Bun)", () => {
    expect(() => preconnectOrigin("https://example.com", undefined)).not.toThrow();
  });

  test("swallows a malformed URL and a throwing preconnect (best-effort)", () => {
    const boom = () => {
      throw new Error("boom");
    };
    expect(() => preconnectOrigin("not a url", boom)).not.toThrow();
    expect(() => preconnectOrigin("https://example.com", boom)).not.toThrow();
  });
});

describe("readWithIdleTimeout (PC1 per-chunk idle-read)", () => {
  test("returns a chunk that arrives within the idle window", async () => {
    let calls = 0;
    const reader = {
      read: async () => {
        calls++;
        return calls === 1
          ? { done: false as const, value: new Uint8Array([1, 2, 3]) }
          : { done: true as const };
      },
      cancel: async () => {},
    };
    const first = await readWithIdleTimeout(reader, 1000);
    expect(first.done).toBe(false);
    if (!first.done) expect(first.value).toEqual(new Uint8Array([1, 2, 3]));
    const second = await readWithIdleTimeout(reader, 1000);
    expect(second.done).toBe(true);
  });

  test("throws and cancels the reader when no chunk arrives before the idle timeout", async () => {
    let cancelled = false;
    const reader = {
      // A read that never resolves (simulates a hung upstream).
      read: () => new Promise<{ done: false; value: Uint8Array }>(() => {}),
      cancel: async () => {
        cancelled = true;
      },
    };
    await expect(readWithIdleTimeout(reader, 20)).rejects.toThrow(/idle for more than 20ms/);
    expect(cancelled).toBe(true);
  });
});
