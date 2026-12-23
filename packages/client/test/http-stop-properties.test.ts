import { expect, test } from "bun:test";
import { createFileRequester, createRequester, NetworkError } from "../src/api/http";

const waits = [undefined, [], [1], [1, 2]] as const;
const pending = () => new Promise<never>(() => {});
const outcome = (call: Promise<unknown>) =>
  Promise.race([call.catch((error: unknown) => error), Bun.sleep(250).then(() => "still pending")]);

test("221ffaf013: cancellation before a read or while obtaining session headers never starts a request", async () => {
  for (const askAgainAfterMs of waits)
    for (const before of [true, false]) {
      let calls = 0;
      const stop = new AbortController();
      const reason = new Error("left the conversation");
      const headers = Promise.withResolvers<Record<string, string>>();
      const read = createRequester({
        headers: () => headers.promise,
        fetch: async () => {
          calls++;
          throw new Error("already canceled");
        },
      });
      if (before) stop.abort(reason);
      const result = outcome(read("/read", { signal: stop.signal, askAgainAfterMs }));
      if (!before) stop.abort(reason);
      headers.resolve({});
      expect(await result).toBe(reason);
      expect(calls).toBe(0);
    }
});

// e97a60afdf extends the deadline to session lookup and cancellation to multipart fetch.
test("9172d416c9: the read deadline covers session headers and network stalls even without cooperative cancellation", async () => {
  for (const phase of ["headers", "fetch", "body"]) {
    for (const askAgainAfterMs of waits) {
      const late = Promise.withResolvers<Record<string, string>>();
      const active: AbortSignal[] = [];
      const read = createRequester({
        readTimeoutMs: 15,
        headers: () => (phase === "headers" ? late.promise : {}),
        fetch: async (_, init) => {
          if (init.signal) active.push(init.signal);
          if (phase === "body") return new Response(new ReadableStream());
          return pending();
        },
      });
      const result = await outcome(read("/read", { askAgainAfterMs }));
      late.resolve({});
      await Bun.sleep(2);
      expect(result).toBeInstanceOf(NetworkError);
      expect(active.length === 0).toBe(phase === "headers");
      expect(active.every((s) => s.aborted)).toBe(true);
    }
  }
});

test("221ffaf013: aborting a live read rejects promptly and prevents every subsequent retry", async () => {
  for (const askAgainAfterMs of waits) {
    const stop = new AbortController();
    const signals: AbortSignal[] = [];
    const read = createRequester({
      fetch: (_, init) => {
        if (init.signal) signals.push(init.signal);
        return pending();
      },
    });
    const result = outcome(read("/read", { askAgainAfterMs, signal: stop.signal }));
    expect(signals).toHaveLength(1);
    stop.abort();
    await Bun.sleep(5);
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  }
});

test("aa6d134558: multipart POST and PUT forward cancellation on fetch, with and without progress", async () => {
  for (const method of ["POST", "PUT"] as const)
    for (const onProgress of [undefined, () => {}]) {
      const stop = new AbortController();
      const form = new FormData();
      const seen: RequestInit[] = [];
      const files = createFileRequester({
        fetch: (_, init) => {
          seen.push(init);
          return new Promise<Response>((_, reject) =>
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          );
        },
      });
      const result = outcome(files.upload("/file", form, method, { signal: stop.signal, onProgress }));
      stop.abort();
      expect(await result).toMatchObject({ name: "AbortError" });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe(method);
      expect(seen[0]?.signal).toBe(stop.signal);
      expect(seen[0]?.body).toBe(form);
    }
});

test("9172d416c9: a slow mutation is never interrupted by a read deadline or submitted twice", async () => {
  for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
    const calls: RequestInit[] = [];
    const done = Promise.withResolvers<Response>();
    const request = createRequester({
      readTimeoutMs: 1,
      fetch: (_, init) => {
        calls.push(init);
        return done.promise;
      },
    });
    const write = request("/change", { method, askAgainAfterMs: [1, 2] });
    await Bun.sleep(5);
    done.resolve(new Response(null, { status: 204 }));
    expect(await write).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBeUndefined();
  }
});
