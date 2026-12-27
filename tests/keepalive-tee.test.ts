/**
 * keepAliveTee (P1) tests — hermetic, no network.
 *
 * The tee wraps a Path P upstream SSE body: it relays every byte UNCHANGED and
 * only interleaves a standard `event: ping` frame into idle gaps at safe SSE
 * event boundaries. These tests feed a controlled ReadableStream and assert
 * (1) verbatim passthrough with no ping while active, (2) a ping IS injected
 * during a silent gap at a complete-event boundary, (3) no ping is ever injected
 * mid-line/mid-event, (4) pull-driven backpressure bounds upstream reads, and
 * (5) clean completion/teardown when the upstream ends, stalls, or is cancelled.
 */
import { describe, expect, test } from "bun:test";
import { keepAliveTee } from "../src/stream/keepalive-tee.ts";

const enc = new TextEncoder();

async function collect(stream: ReadableStream<Uint8Array>): Promise<string> {
  const dec = new TextDecoder();
  let out = "";
  const rd = stream.getReader();
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    if (value) out += dec.decode(value, { stream: true });
  }
  return out;
}

/** Poll until a condition holds (avoids fixed-sleep timing flakiness). */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 1));
  }
}

describe("keepAliveTee (P1)", () => {
  test("relays upstream bytes verbatim and injects no ping when never idle", async () => {
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("event: message_start\ndata: {}\n\n"));
        c.enqueue(enc.encode("event: content_block_delta\ndata: {}\n\n"));
        c.close();
      },
    });
    // Huge idle window so the timer never fires during this fast stream.
    const out = await collect(keepAliveTee(upstream, 1_000_000));
    expect(out).toBe("event: message_start\ndata: {}\n\nevent: content_block_delta\ndata: {}\n\n");
    expect(out).not.toContain("event: ping");
  });

  test("injects a standard ping frame during an idle gap, then relays the rest", async () => {
    let enqueueLate: (() => void) | undefined;
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("event: message_start\ndata: {}\n\n"));
        // Hold the stream open, then emit a final chunk + close later.
        enqueueLate = () => {
          c.enqueue(enc.encode("event: message_stop\ndata: {}\n\n"));
          c.close();
        };
      },
    });
    // Tiny idle window so a ping is injected during the gap before the late chunk.
    const teed = keepAliveTee(upstream, 5);
    const rd = teed.getReader();
    const dec = new TextDecoder();
    let out = "";
    const consume = (async () => {
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        if (value) out += dec.decode(value, { stream: true });
      }
    })();
    await waitFor(() => out.includes('event: ping\ndata: {"type":"ping"}'));
    enqueueLate?.();
    await consume;
    expect(out).toContain('event: ping\ndata: {"type":"ping"}');
    expect(out).toContain("event: message_start");
    expect(out).toContain("event: message_stop");
  });

  test("never injects a ping mid-line/mid-event; resumes at the blank-line boundary", async () => {
    let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        upstreamController = c;
      },
    });
    const teed = keepAliveTee(upstream, 5, 5_000);
    const rd = teed.getReader();
    const dec = new TextDecoder();
    // First chunk ends mid-event: line has no terminator yet.
    upstreamController?.enqueue(
      enc.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":'),
    );
    const first = await rd.read();
    expect(first.done).toBe(false);
    expect(dec.decode(first.value)).toContain("content_block_delta");

    // Ask for the next chunk; the upstream is idle, but the tee is mid-event so
    // it must wait instead of injecting a ping that would corrupt the JSON.
    let secondArrived = false;
    const pending = rd.read().then((r) => {
      secondArrived = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 30)); // bounded absence check (idleMs=5)
    expect(secondArrived).toBe(false);

    // Complete the event (rest of line + blank-line terminator).
    upstreamController?.enqueue(enc.encode('{"text":"hi"}}\n\n'));
    const second = await pending;
    expect(second.done).toBe(false);
    expect(dec.decode(second.value)).toBe('{"text":"hi"}}\n\n');
    upstreamController?.close();
    const end = await rd.read();
    expect(end.done).toBe(true);
  });

  test("a CRLF blank line counts as an event boundary for ping injection", async () => {
    let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        upstreamController = c;
      },
    });
    const teed = keepAliveTee(upstream, 5, 5_000);
    const rd = teed.getReader();
    const dec = new TextDecoder();
    upstreamController?.enqueue(enc.encode("data: {}\r\n\r\n"));
    const first = await rd.read();
    expect(dec.decode(first.value)).toBe("data: {}\r\n\r\n");

    let next = "";
    const pending = rd.read().then((r) => {
      if (!r.done && r.value) next = dec.decode(r.value);
      return r;
    });
    await waitFor(() => next.includes("event: ping"));
    await pending;
    expect(next).toBe('event: ping\ndata: {"type":"ping"}\n\n');
    upstreamController?.close();
    await rd.read();
  });

  test("pull-driven: no upstream read while the consumer is not pulling (bounded queue)", async () => {
    let reads = 0;
    const totalChunks = 50;
    const upstream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          reads++;
          if (reads <= totalChunks) c.enqueue(enc.encode(`data: {"n":${reads}}\n\n`));
          else c.close();
        },
      },
      { highWaterMark: 0 },
    );
    const teed = keepAliveTee(upstream, 1_000_000, 1_000_000);
    // No consumer read yet: with highWaterMark 0 the tee must not pull upstream.
    await new Promise((r) => setTimeout(r, 0));
    expect(reads).toBe(0);

    const rd = teed.getReader();
    const dec = new TextDecoder();
    const first = await rd.read();
    expect(first.done).toBe(false);
    let out = dec.decode(first.value);
    expect(out).toBe('data: {"n":1}\n\n');
    // One chunk consumed -> still only one upstream read happened (no prefetch).
    await new Promise((r) => setTimeout(r, 0));
    expect(reads).toBe(1);

    // Draining the rest yields every chunk verbatim.
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      if (value) out += dec.decode(value, { stream: true });
    }
    expect(out).toContain(`data: {"n":${totalChunks}}\n\n`);
  });

  test("cancelling the teed stream cancels the upstream reader", async () => {
    let cancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("event: message_start\ndata: {}\n\n"));
        // never closes
      },
      cancel() {
        cancelled = true;
      },
    });
    const teed = keepAliveTee(upstream, 1_000_000);
    const rd = teed.getReader();
    await rd.read(); // first chunk
    await rd.cancel(new Error("client gone"));
    expect(cancelled).toBe(true);
  });

  test("cancelling while a pull is awaiting the upstream tears down cleanly", async () => {
    let cancelled = false;
    let pullStarted = false;
    const upstream = new ReadableStream<Uint8Array>({
      pull() {
        pullStarted = true;
      },
      cancel() {
        cancelled = true;
      },
    });
    const teed = keepAliveTee(upstream, 1_000_000, 5_000);
    const rd = teed.getReader();
    const pending = rd.read();
    await waitFor(() => pullStarted);
    await rd.cancel(new Error("client gone"));
    await expect(pending).resolves.toMatchObject({ done: true });
    expect(cancelled).toBe(true);
  });

  // A1: Path P had NO upstream stall bound — a bare reader.read() hangs forever
  // on a silent upstream, and the tee's own pings keep the client watchdog from
  // firing either. The pump now uses readWithIdleTimeout, so a stalled upstream
  // fails the client stream cleanly within the idle bound instead of hanging.
  test("a stalled upstream fails the client stream within the idle bound", async () => {
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("event: message_start\ndata: {}\n\n"));
        // Then silence forever (never closes).
      },
    });
    // ping idle 5ms (pings keep flowing), stream idle 60ms (the stall bound).
    const teed = keepAliveTee(upstream, 5, 60);
    const start = Date.now();
    // collect() rejects when the teed stream errors (rather than ending cleanly).
    await expect(collect(teed)).rejects.toThrow(/idle for more than 60ms/);
    // It failed on the idle bound — not by hanging.
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  // A1 (regression): the idle bound must not trip a HEALTHY-but-slow stream.
  // A gap larger than the ping idle (so a ping is injected) but smaller than the
  // stream idle still relays every byte verbatim.
  test("a healthy slow stream relays every byte verbatim and still pings", async () => {
    let enqueueLate: (() => void) | undefined;
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("event: message_start\ndata: {}\n\n"));
        enqueueLate = () => {
          c.enqueue(enc.encode("event: message_stop\ndata: {}\n\n"));
          c.close();
        };
      },
    });
    // ping idle 10ms, stream idle 5s — a 50ms gap pings but never trips the bound.
    const teed = keepAliveTee(upstream, 10, 5_000);
    const rd = teed.getReader();
    const dec = new TextDecoder();
    let out = "";
    const consume = (async () => {
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        if (value) out += dec.decode(value, { stream: true });
      }
    })();
    await waitFor(() => out.includes('event: ping\ndata: {"type":"ping"}'));
    enqueueLate?.();
    await consume;
    expect(out).toContain('event: ping\ndata: {"type":"ping"}');
    // Both real frames are relayed byte-for-byte, in order, uninterrupted.
    expect(out).toContain("event: message_start\ndata: {}\n\n");
    expect(out).toContain("event: message_stop\ndata: {}\n\n");
  });
});
