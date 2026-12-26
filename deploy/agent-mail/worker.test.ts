import { expect, test } from "bun:test";
import { verifyAgentMail } from "../../packages/adapters/src/agent-mail";
// @ts-expect-error: the Worker is plain JavaScript, run by Cloudflare.
import worker, { deliver, retryPending } from "./src/worker.js";

const SECRET = "w".repeat(40);
const env = (extra: Record<string, unknown> = {}) => ({
  DOUGBOT_URL: "https://dougbot.example.com/",
  DOUGBOT_SECRET: SECRET,
  ...extra,
});
const raw = new TextEncoder().encode("Subject: hi\r\n\r\nhello");

/** A server that checks the signature as the real one does, and answers `status` for known addresses. */
function server(known: string[], status = 200) {
  const calls: { url: string; to: string }[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const body = new Uint8Array(init.body as Uint8Array);
    const { to } = verifyAgentMail(SECRET, headers, body);
    calls.push({ url, to });
    return new Response(null, { status: known.includes(to) ? status : 404 });
  };
  return { calls, fetcher };
}

/** R2's few calls the Worker makes, in memory. */
function bucket() {
  const objects = new Map<string, { body: Uint8Array; customMetadata: Record<string, string> }>();
  return {
    objects,
    async put(key: string, body: Uint8Array, o: { customMetadata: Record<string, string> }) {
      objects.set(key, { body, customMetadata: o.customMetadata });
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { customMetadata: o.customMetadata, arrayBuffer: async () => o.body.buffer } : null;
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      return {
        objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
        truncated: false,
      };
    },
  };
}

test("the Worker signs each message as the server checks it, and reads the server's answer", async () => {
  const s = server(["doug@agents.example.com"]);
  const message = { delivery: crypto.randomUUID(), to: "doug@agents.example.com", from: "a@b.com", raw };
  expect(await deliver(env(), message, s.fetcher)).toBe("delivered");
  expect(s.calls[0]?.url).toBe("https://dougbot.example.com/api/webhooks/agent-mail");
  expect(await deliver(env(), { ...message, to: "nobody@agents.example.com" }, s.fetcher)).toBe("unknown");
  expect(await deliver(env(), message, server(["doug@agents.example.com"], 503).fetcher)).toBe("failed");
  expect(await deliver(env({ DOUGBOT_SECRET: "" }), message, s.fetcher)).toBe("failed");
});

test("an unknown address bounces; a message the server can't take is kept and sent again later", async () => {
  const pending = bucket();
  let rejected = "";
  const incoming = (to: string) => ({
    to,
    from: "a@b.com",
    rawSize: raw.byteLength,
    raw: new Response(raw).body,
    setReject: (why: string) => {
      rejected = why;
    },
  });
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    await worker.email(incoming("nobody@agents.example.com"), env({ PENDING: pending }));
    expect(rejected).toBe("This address does not exist");

    rejected = "";
    globalThis.fetch = (async () => new Response(null, { status: 502 })) as unknown as typeof fetch;
    await worker.email(incoming("doug@agents.example.com"), env({ PENDING: pending }));
    expect(rejected).toBe("");
    expect(pending.objects.size).toBe(1);
  } finally {
    globalThis.fetch = realFetch;
  }
  // Still down: kept. Back up: delivered and let go.
  expect(await retryPending(env({ PENDING: pending }), server([], 503).fetcher)).toEqual({
    delivered: 0,
    kept: 0,
    dropped: 1,
  });
});

test("a kept message goes once the server is back, and is let go after three days", async () => {
  const pending = bucket();
  const now = Date.now();
  await pending.put("pending/0a1b2c3d-first", raw, {
    customMetadata: { to: "doug@agents.example.com", from: "", first: String(now) },
  });
  await pending.put("pending/0a1b2c3d-second", raw, {
    customMetadata: { to: "doug@agents.example.com", from: "", first: String(now - 4 * 86_400_000) },
  });
  const down = server(["doug@agents.example.com"], 503);
  expect(await retryPending(env({ PENDING: pending }), down.fetcher, now)).toEqual({
    delivered: 0,
    kept: 1,
    dropped: 1,
  });
  const up = server(["doug@agents.example.com"]);
  expect(await retryPending(env({ PENDING: pending }), up.fetcher, now)).toEqual({ delivered: 1, kept: 0, dropped: 0 });
  expect(pending.objects.size).toBe(0);
});

test("retryPending processes pending messages with bounded concurrency and batch-deletes delivered keys", async () => {
  const pending = bucket();
  const deleteCalls: Array<string | string[]> = [];
  const baseDelete = pending.delete.bind(pending);
  pending.delete = async (keys: string | string[]) => {
    deleteCalls.push(keys);
    await baseDelete(keys);
  };
  const now = Date.now();
  for (let i = 0; i < 16; i++) {
    await pending.put(`pending/msg-${i}`, raw, {
      customMetadata: { to: "doug@agents.example.com", from: "", first: String(now) },
    });
  }
  let inFlight = 0;
  let maxInFlight = 0;
  const fetcher = async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Bun.sleep(10);
    inFlight--;
    return new Response(null, { status: 200 });
  };
  const res = await retryPending(env({ PENDING: pending }), fetcher, now);
  expect(res).toEqual({ delivered: 16, kept: 0, dropped: 0 });
  expect(pending.objects.size).toBe(0);
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(8);
  expect(deleteCalls.length).toBe(1);
  expect(Array.isArray(deleteCalls[0]) && deleteCalls[0].length).toBe(16);
});
