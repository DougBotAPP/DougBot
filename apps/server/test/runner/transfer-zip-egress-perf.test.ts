import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { MachineRequest } from "@dougbot/adapters/machine-protocol";
import { readZip } from "@dougbot/engine";
import { onOwnNetwork } from "../../runner/egress";
import { redactDeep } from "../../runner/mcp";
import { type FetchLike, pushPath } from "../../runner/push";
import { agentSecrets, handleSecret } from "../../runner/secrets";
import { Supervisor, UPLOAD_CHUNK_BYTES, type WorkerProcess } from "../../runner/supervisor";
import { WorkerLink } from "../../runner/worker";
import { crc32, ZipWriter } from "../../runner/zip";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  removeDirs(dirs);
});

const AGENT = { id: "a1b2c3d4-0000-7000-8000-000000000001", handle: "ana" };

function chunkedStream(data: Uint8Array, chunkSize: number, onCancel?: () => void): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(data.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    },
    cancel() {
      onCancel?.();
    },
  });
}

function makeSupervisorPair(opts: { fetch: FetchLike }) {
  const home = tempDir("sup-perf-");
  dirs.push(home);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const link = new WorkerLink(stdin, stdout);
  let resolveExit!: () => void;
  const exited = new Promise<void>((r) => {
    resolveExit = r;
  });
  let killed = false;
  const proc: WorkerProcess = {
    stdin,
    stdout,
    exited,
    kill: () => {
      if (killed) return;
      killed = true;
      stdin.destroy();
      stdout.destroy();
      resolveExit();
    },
  };
  const sup = new Supervisor({
    home,
    user: () => ({ id: AGENT.id, user: "ag-a1b2c3d4", uid: 21000 }),
    start: () => proc,
    token: "agm_test",
    server: "http://127.0.0.1:3000",
    send: () => true,
    state: () => ({
      access: { folders: [], tools: { claude: false, codex: false, commands: true } },
      paused: { paused: false },
      limits: { maxConcurrentTasks: 4, taskMaxSeconds: 600, brainIdleMinutes: 30, brainMaxProcesses: 4 },
    }),
    log: () => {},
    fetch: opts.fetch,
  });
  sup.boot();
  sup.attach();
  cleanups.push(async () => {
    proc.kill();
    await sup.close(50);
  });
  return { home, stdin, stdout, link, proc, sup };
}

function referenceCrc32(data: Uint8Array, previous = 0): number {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = ~previous >>> 0;
  for (let i = 0; i < data.length; i++) crc = (table[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  return ~crc >>> 0;
}

describe("runner transfer, secret cache, egress, and zip regressions", () => {
  test("pull coalesces 16 KB TLS chunks up to UPLOAD_CHUNK_BYTES with byte-exact SHA-256", async () => {
    const sizeBytes = 3 * UPLOAD_CHUNK_BYTES + 12_345;
    const payload = Buffer.alloc(sizeBytes);
    for (let i = 0; i < sizeBytes; i += 1021) payload[i] = i & 0xff;
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    let chunkFrames = 0;
    const pair = makeSupervisorPair({
      fetch: async () => new Response(chunkedStream(payload, 16 * 1024), { status: 200 }),
    });
    // Count `pull.chunk` lines written to worker stdin.
    const origWrite = pair.stdin.write.bind(pair.stdin);
    pair.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === "string" && chunk.includes('"type":"pull.chunk"')) chunkFrames++;
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof pair.stdin.write;

    const pullId = "pull-coalesce-1";
    pair.link.dial("ws://local", {
      onOpen: () => {
        pair.stdout.write(`${JSON.stringify({ type: "hello", token: "x", version: "1", protocol: 22 })}\n`);
      },
      onMessage: (raw) => {
        const msg = JSON.parse(raw) as { type: string; id?: string; op?: string };
        if (msg.type === "request" && msg.op === "pull") {
          const reqId = msg.id as string;
          void pair.link
            .fetch("http://127.0.0.1:3000/pull", {
              method: "GET",
              headers: { "x-dougbot-pull-id": pullId },
            })
            .then(async (res) => {
              const h = createHash("sha256");
              let got = 0;
              for await (const c of res.body as ReadableStream<Uint8Array>) {
                got += c.byteLength;
                h.update(c);
              }
              pair.stdout.write(
                `${JSON.stringify({ type: "result", id: reqId, ok: true, data: { size: got, sha256: h.digest("hex") } })}\n`,
              );
            });
        }
      },
      onClose: () => {},
    });

    const result = (await pair.sup.run(
      { op: "pull", path: "big.bin", url: "https://agentes.test/p/1", pullId, size: sizeBytes, agent: AGENT },
      { signal: new AbortController().signal, output: () => {} },
    )) as { size: number; sha256: string };

    expect(result).toEqual({ size: sizeBytes, sha256: expectedSha });
    // 3 * 1 MiB + 12 KB = 4 coalesced frames instead of ~193 uncoalesced 16 KB frames.
    expect(chunkFrames).toBe(4);
  });

  test("pull never hangs when the worker dies mid-pull while stdin flush is stalled", async () => {
    const payload = Buffer.alloc(3 * UPLOAD_CHUNK_BYTES, 0xab);
    let streamCanceled = false;
    const pair = makeSupervisorPair({
      fetch: async () =>
        new Response(
          chunkedStream(payload, 16 * 1024, () => {
            streamCanceled = true;
          }),
          { status: 200 },
        ),
    });

    let stalledChunkSeen = false;
    const origWrite = pair.stdin.write.bind(pair.stdin);
    pair.stdin.write = ((line: string | Uint8Array, cb?: unknown) => {
      if (typeof line === "string" && line.includes('"type":"pull.chunk"')) {
        // Hold the flush callback indefinitely to simulate a wedged pipe to a dying worker.
        stalledChunkSeen = true;
        return origWrite(line);
      }
      return (origWrite as (...args: unknown[]) => boolean)(line, cb);
    }) as typeof pair.stdin.write;

    const pullId = "pull-dead-worker";
    pair.link.dial("ws://local", {
      onOpen: () => {
        pair.stdout.write(`${JSON.stringify({ type: "hello", token: "x", version: "1", protocol: 22 })}\n`);
      },
      onMessage: (raw) => {
        const msg = JSON.parse(raw) as { type: string; op?: string };
        if (msg.type === "request" && msg.op === "pull") {
          pair.stdout.write(`${JSON.stringify({ type: "pull.start", pullId })}\n`);
        }
      },
      onClose: () => {},
    });

    const reqPromise = pair.sup.run(
      { op: "pull", path: "big.bin", url: "https://agentes.test/p/dead", pullId, size: payload.length, agent: AGENT },
      { signal: new AbortController().signal, output: () => {} },
    );

    const start = Date.now();
    while (!stalledChunkSeen && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 5));
    expect(stalledChunkSeen).toBe(true);

    // Kill the worker while pull() is awaiting stdin.write's flush callback.
    pair.proc.kill();
    await expect(reqPromise).rejects.toMatchObject({ code: "dropped" });

    // Upstream response stream must be canceled promptly (not leaked or hung).
    const cancelWaitStart = Date.now();
    while (!streamCanceled && Date.now() - cancelWaitStart < 1000) await new Promise((r) => setTimeout(r, 5));
    expect(streamCanceled).toBe(true);
  });

  test("pushPath skips inPieces for custom fetch links, keeps inPieces for direct HTTP PUTs, and Supervisor parses each worker line once", async () => {
    const ws = tempDir("push-perf-");
    dirs.push(ws);
    const bytes = Buffer.alloc(1_500_000);
    for (let i = 0; i < bytes.length; i += 257) bytes[i] = i & 0xff;
    const expectedSha = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(ws, "video.bin"), bytes);

    // 1. Custom fetch (worker link): body is passed directly as Uint8Array (not a paced ReadableStream).
    let customBodyWasUint8Array = false;
    const customRes = await pushPath({
      workspaceReal: ws,
      token: "unused",
      path: "video.bin",
      url: "https://agentes.test/u/1",
      uploadId: "up-custom",
      maxBytes: 2_000_000,
      fetch: async (_url, init) => {
        customBodyWasUint8Array = init.body instanceof Uint8Array;
        expect(Buffer.from(init.body as Uint8Array).equals(bytes)).toBe(true);
        return new Response(null, { status: 204 });
      },
    });
    expect(customBodyWasUint8Array).toBe(true);
    expect(customRes.sha256).toBe(expectedSha);

    // 2. Direct HTTP PUT (no opts.fetch): still paces > 256 KB bodies via inPieces ReadableStream for pasta.
    const origGlobalFetch = globalThis.fetch;
    let directBodyWasStream = false;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      directBodyWasStream = init?.body instanceof ReadableStream;
      const got = new Uint8Array(await new Response(init?.body).arrayBuffer());
      expect(Buffer.from(got).equals(bytes)).toBe(true);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const directRes = await pushPath({
        workspaceReal: ws,
        token: "agm_x",
        path: "video.bin",
        url: "https://agentes.test/u/2",
        uploadId: "up-direct",
        maxBytes: 2_000_000,
      });
      expect(directRes.sha256).toBe(expectedSha);
      expect(directBodyWasStream).toBe(true);
    } finally {
      globalThis.fetch = origGlobalFetch;
    }

    // 3. Single JSON.parse in Supervisor.fromWorker for upload.chunk frames.
    const uploaded: Buffer[] = [];
    const pair = makeSupervisorPair({
      fetch: async (_url, init) => {
        uploaded.push(Buffer.from(init.body as Uint8Array));
        return new Response('{"ok":true}', { status: 200 });
      },
    });

    const uploadId = "up-single-parse";
    pair.link.dial("ws://local", {
      onOpen: () => {
        pair.stdout.write(`${JSON.stringify({ type: "hello", token: "x", version: "1", protocol: 22 })}\n`);
      },
      onMessage: (raw) => {
        const msg = JSON.parse(raw) as { type: string; id?: string; op?: string };
        if (msg.type === "request" && msg.op === "push") {
          const reqId = msg.id as string;
          void pushPath({
            workspaceReal: ws,
            token: "unused",
            path: "video.bin",
            url: "https://agentes.test/u/3",
            uploadId,
            maxBytes: 2_000_000,
            fetch: pair.link.fetch,
          }).then((data) => {
            pair.stdout.write(`${JSON.stringify({ type: "result", id: reqId, ok: true, data })}\n`);
          });
        }
      },
      onClose: () => {},
    });

    let uploadChunkParses = 0;
    const origParse = JSON.parse;
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (typeof text === "string" && text.includes('"type":"upload.chunk"')) uploadChunkParses++;
      return origParse(text, reviver);
    }) as typeof JSON.parse;
    try {
      const req: MachineRequest = {
        op: "push",
        path: "video.bin",
        url: "https://agentes.test/u/3",
        uploadId,
        maxBytes: 2_000_000,
        agent: AGENT,
      };
      const pushed = (await pair.sup.run(req, { signal: new AbortController().signal, output: () => {} })) as {
        size: number;
        sha256: string;
      };
      expect(pushed.sha256).toBe(expectedSha);
      expect(uploaded[0]?.equals(bytes)).toBe(true);
      // 1.5 MB = 2 upload.chunk frames; each line must be JSON.parsed only once by Supervisor (never twice).
      expect(uploadChunkParses).toBe(2);
    } finally {
      JSON.parse = origParse;
    }
  });

  test("secrets store cache serves repeated agentSecrets calls and invalidates on external disk edits & deletions", async () => {
    const home = tempDir("sec-cache-");
    dirs.push(home);
    const secretsDir = path.join(home, "secrets");
    const agentDir = path.join(secretsDir, "a1b2c3d4");
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const storePath = path.join(agentDir, "store.json");

    writeFileSync(
      storePath,
      JSON.stringify({
        secrets: [{ name: "API_TOKEN", target: { kind: "env" }, value: "tok_first_111111", deliveredAt: "2026-01-01" }],
      }),
      { mode: 0o600 },
    );

    const s1 = await agentSecrets(secretsDir, AGENT);
    expect(s1?.env.API_TOKEN).toBe("tok_first_111111");
    expect(s1?.redact("val=tok_first_111111")).toBe("val=[secret:API_TOKEN]");

    // Repeated call reuses the cached precompiled redactor cleanly.
    const s2 = await agentSecrets(secretsDir, AGENT);
    expect(s2?.redact).toBe(s1?.redact);

    // External modification with a different value (and bumped mtime) is picked up immediately.
    writeFileSync(
      storePath,
      JSON.stringify({
        secrets: [
          { name: "API_TOKEN", target: { kind: "env" }, value: "tok_second_22222222", deliveredAt: "2026-01-01" },
          { name: "SECOND_KEY", target: { kind: "env" }, value: "sec_other_333333", deliveredAt: "2026-01-01" },
        ],
      }),
      { mode: 0o600 },
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(storePath, future, future);

    const s3 = await agentSecrets(secretsDir, AGENT);
    expect(s3?.env.API_TOKEN).toBe("tok_second_22222222");
    expect(s3?.env.SECOND_KEY).toBe("sec_other_333333");
    if (!s3) throw new Error("expected s3");
    expect(redactDeep({ a: "tok_second_22222222", b: ["sec_other_333333", "plain"] }, s3.redact)).toEqual({
      a: "[secret:API_TOKEN]",
      b: ["[secret:SECOND_KEY]", "plain"],
    });

    // In-process mutation through handleSecret invalidates immediately too.
    await handleSecret(secretsDir, AGENT, home, {
      action: "remove",
      name: "API_TOKEN",
      throughOrder: "2026-12-31T00:00:00.000Z|req-remove-1",
    });
    const s4 = await agentSecrets(secretsDir, AGENT);
    expect(s4?.env.API_TOKEN).toBeUndefined();
    expect(s4?.env.SECOND_KEY).toBe("sec_other_333333");

    // External removal of store.json clears cache cleanly.
    rmSync(storePath, { force: true });
    expect(await agentSecrets(secretsDir, AGENT)).toBeNull();
  });

  test("onOwnNetwork caches default interface BlockList and never caches injected interfaces", () => {
    const netA: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      en0: [
        {
          address: "198.51.100.20",
          cidr: "198.51.100.20/24",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "",
          internal: false,
        },
      ],
    };
    const netB: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      en0: [
        {
          address: "203.0.113.10",
          cidr: "203.0.113.10/24",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "",
          internal: false,
        },
      ],
    };
    expect(onOwnNetwork("198.51.100.5", netA)).toBe(true);
    expect(onOwnNetwork("198.51.100.5", netB)).toBe(false);
    expect(onOwnNetwork("203.0.113.99", netB)).toBe(true);
    expect(onOwnNetwork("not-an-ip")).toBe(false);

    // 2,000 repeated calls against host interfaces stay consistent and fast.
    const loopback = onOwnNetwork("127.0.0.1");
    const pub = onOwnNetwork("8.8.8.8");
    for (let i = 0; i < 2000; i++) {
      expect(onOwnNetwork("127.0.0.1")).toBe(loopback);
      expect(onOwnNetwork("8.8.8.8")).toBe(pub);
    }
  });

  test("crc32 and ZipWriter match reference bit-for-bit across running checksums, limits, and 5,000 files", () => {
    // crc32 parity across empty, small, high-bit running previous, and 1 MB payload.
    const enc = new TextEncoder();
    for (const s of ["", "a", "123456789", "The quick brown fox jumps over the lazy dog"]) {
      const b = enc.encode(s);
      expect(crc32(b)).toBe(referenceCrc32(b));
    }
    const big = new Uint8Array(1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 37 + (i >> 7)) & 0xff;
    expect(crc32(big)).toBe(referenceCrc32(big));
    // Running crc32 across chunks with high-bit intermediate values.
    let running = 0;
    for (let at = 0; at < big.length; at += 65_537) {
      running = crc32(big.subarray(at, at + 65_537), running);
    }
    expect(running).toBe(referenceCrc32(big));

    // Rejecting an oversized entry must leave centralBytes consistent so finish() still yields a valid ZIP.
    const capped = new ZipWriter(400);
    capped.addFile("ok.txt", enc.encode("small payload"), new Date(2026, 0, 1, 12, 0, 0));
    expect(() => capped.addFile("too-big.bin", new Uint8Array(randomBytes(1000)))).toThrow();
    const validAfterRefusal = capped.finish();
    const unpacked = readZip(validAfterRefusal, { maxFiles: 10, maxBytes: 1000 });
    expect(unpacked.map((e) => [e.path, new TextDecoder().decode(e.data)])).toEqual([["ok.txt", "small payload"]]);

    // 5,000-file archive (O(N) incremental centralBytes) round-trips cleanly.
    const fixedTime = new Date(2026, 0, 1, 12, 0, 0);
    const body = enc.encode("entry payload");
    const zip = new ZipWriter();
    for (let i = 0; i < 5_000; i++) zip.addFile(`d${i % 50}/f_${i}.txt`, body, fixedTime);
    const archive = zip.finish();
    expect(zip.entries).toBe(5_000);
    const entries = readZip(archive, { maxFiles: 10_000, maxBytes: 50_000_000 });
    expect(entries).toHaveLength(5_000);
    expect(entries[0]?.path).toBe("d0/f_0.txt");
    expect(entries[4999]?.path).toBe("d49/f_4999.txt");
  });
});
