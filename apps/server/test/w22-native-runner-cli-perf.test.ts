import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PG_MAJOR, PGLITE_VERSION } from "@dougbot/db";
import { BRAND_NAME, brandText } from "../../../packages/setup/src/brand-text";
import { BRAND_NAME as LIB_BRAND_NAME, brandText as libBrandText } from "../../../packages/setup/src/lib";
import { EXTERNAL } from "../../../scripts/native-package";
import { runningAdbServer } from "../runner/adb";
import { type ClaudeProcess, ClaudeStreamParser, runTurnOnProcess } from "../runner/brain";
import { procNetTcpOwnsPort } from "../runner/browser";
import { LOOK_VERSION } from "../runner/desktop-look";
import { RUNNER_VERSION } from "../runner/errors";
import { runCommand } from "../runner/exec";
import { gitSync } from "../runner/git";
import { ByteReader } from "../runner/rfb";
import { TaskManager } from "../runner/tasks";
import { usbmuxDeviceId, usbmuxFrame } from "../runner/usbmux";
import { EXIT } from "../src/native";
import { EXIT_OTHER_BUILD } from "../src/start";

const ROOT = path.resolve(import.meta.dir, "../../..");
const dirs: string[] = [];
const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

test("native.ts keeps heavy server/db/engine/setup imports lazy and builds a tiny split entry", async () => {
  expect(EXIT.otherBuild).toBe(EXIT_OTHER_BUILD);
  const src = readFileSync(path.join(ROOT, "apps/server/src/native.ts"), "utf8");
  const staticImports = transpiler
    .scanImports(src)
    .filter((i) => i.kind === "import-statement")
    .map((i) => i.path);
  for (const heavy of [
    "@dougbot/engine",
    "@dougbot/db",
    "@dougbot/config",
    "@dougbot/adapters",
    "@dougbot/i18n/help",
    "@dougbot/setup/src/lib",
    "./start",
    "./telemetry",
    "./public-tunnel",
  ]) {
    expect(staticImports).not.toContain(heavy);
  }

  const outdir = tempDir("w22-native-build-");
  const built = await Bun.build({
    entrypoints: [
      path.join(ROOT, "apps/server/src/native.ts"),
      path.join(ROOT, "apps/server/src/freeze-watch-worker.ts"),
    ],
    target: "bun",
    outdir,
    external: EXTERNAL,
    splitting: true,
    minify: true,
  });
  expect(built.success).toBe(true);
  const entry = readFileSync(path.join(outdir, "native.js"));
  // Was 61.8 MB monolithic; split + lazy entry stays tiny (< 256 KB).
  expect(entry.length).toBeLessThan(256 * 1024);

  const proc = Bun.spawn([process.execPath, path.join(outdir, "native.js"), "version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ pgMajor: PG_MAJOR, pglite: PGLITE_VERSION });
}, 60_000);

test("runner/main.ts uses lazy subcommand imports and serves --version without loading daemon/browser", async () => {
  const src = readFileSync(path.join(ROOT, "apps/server/runner/main.ts"), "utf8");
  const staticImports = transpiler
    .scanImports(src)
    .filter((i) => i.kind === "import-statement")
    .map((i) => i.path);
  for (const heavy of [
    "./daemon",
    "./browser",
    "./desktop",
    "./worker",
    "./host",
    "./mcp",
    "./tasks",
    "./box",
    "./rfb",
    "./pairing",
    "./doctor",
    "@dougbot/setup/src/term",
  ]) {
    expect(staticImports).not.toContain(heavy);
  }
  const proc = Bun.spawn([process.execPath, path.join(ROOT, "apps/server/runner/main.ts"), "--version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  expect(code).toBe(0);
  expect(stdout.trim()).toBe(RUNNER_VERSION);
});

test("browser.ts procNetTcpOwnsPort parses /proc/net/tcp without sync ss/ps subprocesses", () => {
  const loopback = os.endianness() === "BE" ? "7F000001" : "0100007F";
  const sample = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    `   0: ${loopback}:2406 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 100`,
    `   1: 00000000:2407 00000000:0000 0A 00000000:00000000 00:00000000 00:00000000  1000        0 101`,
    `   2: ${loopback}:2407 00000000:0000 0A 00000000:00000000 00:00000000 00:00000000  2000        0 102`,
    `   3: ${loopback}:2408 00000000:0000 01 00000000:00000000 00:00000000 00:00000000  1000        0 103`,
    "   4: 0A000001:2409 00000000:0000 0A 00000000:00000000 00:00000000 00:00000000  1000        0 104",
  ].join("\n");
  expect(procNetTcpOwnsPort(sample, 0x2406, 1000)).toBe(true);
  expect(procNetTcpOwnsPort(sample, 0x2406, 2000)).toBe(false);
  // Port 0x2407 has two listeners owned by different UIDs: must be rejected.
  expect(procNetTcpOwnsPort(sample, 0x2407, 1000)).toBe(false);
  // ESTABLISHED (01) is not LISTEN (0A).
  expect(procNetTcpOwnsPort(sample, 0x2408, 1000)).toBe(false);
  // Non-loopback/non-0.0.0.0 listener is ignored.
  expect(procNetTcpOwnsPort(sample, 0x2409, 1000)).toBe(false);

  const src = readFileSync(path.join(ROOT, "apps/server/runner/browser.ts"), "utf8");
  expect(src).not.toContain('spawnSync("ss"');
  expect(src).not.toContain('spawnSync("ps"');
});

test("ByteReader (rfb.ts) handles 4 MiB chunked streams in linear time with exact byte ordering", async () => {
  const reader = new ByteReader();
  const chunkCount = 256;
  const chunkSize = 16 * 1024;
  for (let i = 0; i < chunkCount; i++) {
    const b = Buffer.allocUnsafe(chunkSize);
    b.fill(i & 0xff);
    reader.push(b);
  }
  const head = await reader.read(12);
  expect(head.length).toBe(12);
  expect(head.every((v) => v === 0)).toBe(true);

  // Read across chunk boundary
  const cross = await reader.read(chunkSize);
  expect(cross.length).toBe(chunkSize);
  expect(cross[0]).toBe(0);
  expect(cross[chunkSize - 12]).toBe(1);

  const rest = reader.rest();
  expect(rest.length).toBe(chunkCount * chunkSize - 12 - chunkSize);
  expect(rest[rest.length - 1]).toBe((chunkCount - 1) & 0xff);
  expect(reader.rest().length).toBe(0);

  // Buffered data is returned even after fail(); subsequent reads fail with the recorded error.
  reader.push(Buffer.from("abcd"));
  reader.fail(new Error("closed"));
  expect((await reader.read(4)).toString()).toBe("abcd");
  await expect(reader.read(1)).rejects.toThrow("closed");
});

test("runningAdbServer (adb.ts) reassembles multi-chunk protobuf responses without O(N^2) concat", async () => {
  const adbPath = "/usr/local/android-sdk/platform-tools/adb";
  const pathBytes = Buffer.from(adbPath, "utf8");
  // Protobuf field 7 (wire type 2 = length-delimited): tag = (7 << 3) | 2 = 0x3a
  const payload = Buffer.concat([Buffer.from([0x3a, pathBytes.length]), pathBytes]);
  const frame = Buffer.concat([Buffer.from(`OKAY${payload.length.toString(16).padStart(4, "0")}`, "latin1"), payload]);

  const srv = net.createServer((socket) => {
    socket.once("data", () => {
      // Send in fragmented 3-byte chunks to exercise chunked header & body assembly.
      let at = 0;
      const sendNext = () => {
        if (at >= frame.length) return;
        socket.write(frame.subarray(at, at + 3));
        at += 3;
        setTimeout(sendNext, 1);
      };
      sendNext();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  closers.push(() => srv.close());
  const port = (srv.address() as net.AddressInfo).port;

  expect(await runningAdbServer(port, 3000)).toBe(adbPath);
});

test.skipIf(process.platform === "win32")(
  "usbmuxDeviceId (usbmux.ts) reassembles fragmented plist frames cleanly",
  async () => {
    const dir = tempDir("w22-usbmux-");
    const sock = path.join(dir, "usbmuxd.sock");
    const udid = "00008110-000A1B2C3D4E5F60";
    const body = Buffer.from(
      `<?xml version="1.0"?><plist version="1.0"><dict><key>DeviceList</key><array><dict><key>Properties</key><dict><key>ConnectionType</key><string>USB</string><key>SerialNumber</key><string>${udid}</string><key>DeviceID</key><integer>42</integer></dict></dict></array></dict></plist>`,
      "utf8",
    );
    const head = Buffer.alloc(16);
    head.writeUInt32LE(16 + body.length, 0);
    head.writeUInt32LE(1, 4);
    head.writeUInt32LE(8, 8);
    head.writeUInt32LE(1, 12);
    const frame = Buffer.concat([head, body]);
    expect(usbmuxFrame({ MessageType: "ListDevices" }, 1).length).toBeGreaterThan(16);

    const srv = net.createServer((socket) => {
      socket.once("data", () => {
        let at = 0;
        const pump = () => {
          if (at >= frame.length) return;
          socket.write(frame.subarray(at, at + 5));
          at += 5;
          setTimeout(pump, 1);
        };
        pump();
      });
    });
    await new Promise<void>((resolve) => srv.listen(sock, resolve));
    closers.push(() => srv.close());

    expect(await usbmuxDeviceId(udid, sock)).toBe(42);
  },
);

test.skipIf(process.platform === "win32")(
  "exec.ts redacts streamed + final output once per chunk while catching split secrets",
  async () => {
    const ws = tempDir("w22-exec-");
    const secret = "TOP_SECRET_VALUE_987654321";
    let calls = 0;
    const redact = (text: string) => {
      calls++;
      return text.replaceAll(secret, "<redacted>");
    };
    const streamed: string[] = [];
    const res = await runCommand({
      command: `printf 'prefix-%s' '${secret.slice(0, 10)}'; sleep 0.05; printf '%s-suffix\\n' '${secret.slice(10)}'`,
      cwd: ws,
      timeoutSeconds: 10,
      batchMs: 10,
      redact,
      redactHold: secret.length - 1,
      onOutput: (stream, chunk) => {
        if (stream === "stdout") streamed.push(chunk);
      },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("prefix-<redacted>-suffix\n");
    expect(streamed.join("")).toBe("prefix-<redacted>-suffix\n");
    // Before: called per chunk in keep(), per batch in flush(), AND over full stdout/stderr in finish().
    // After: called only in ingest() per chunk + final flush of stdout/stderr (no flush() or finish() re-scans).
    expect(calls).toBeLessThanOrEqual(8);
  },
);

test.skipIf(process.platform === "win32")(
  "gitSync parallelizes multi-repo updates while preserving exact order and checkout metadata",
  async () => {
    const root = tempDir("w22-git-");
    const remotes = path.join(root, "remotes");
    const agentDir = path.join(root, "agent");
    const gitDir = path.join(root, "git");
    const gitConfig = path.join(root, "gitconfig");
    mkdirSync(remotes, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    const base = "http://proxy.test/api/git/org/conn/";
    writeFileSync(
      gitConfig,
      `[user]\n\tname = Test\n\temail = test@example.com\n[url "${remotes}/"]\n\tinsteadOf = ${base}\n`,
    );
    const env = { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
    const runG = (args: string[], cwd: string) => {
      const r = Bun.spawnSync(["git", ...args], {
        cwd,
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    const repos = ["acme/one", "acme/two", "acme/three", "acme/four"];
    for (const repo of repos) {
      const bare = path.join(remotes, `${repo}.git`);
      const seed = path.join(root, `seed-${repo.replace("/", "-")}`);
      mkdirSync(bare, { recursive: true });
      mkdirSync(seed, { recursive: true });
      runG(["init", "--bare", "-b", "main", bare], root);
      runG(["init", "-b", "main", seed], root);
      writeFileSync(path.join(seed, "README.md"), `# ${repo}\n`);
      runG(["add", "."], seed);
      runG(["commit", "-m", "init"], seed);
      runG(["remote", "add", "origin", bare], seed);
      runG(["push", "-u", "origin", "main"], seed);
    }

    const token = `agtgit1.${"a".repeat(20)}.${"b".repeat(30)}`;
    const ctx = {
      folder: agentDir,
      gitDir,
      agent: { id: "0193aaaa-0000-7000-8000-000000000001", handle: "dev", name: "Dev" },
      signal: new AbortController().signal,
      env,
    };
    const req = {
      proxy: { base, token },
      author: { name: "Dev", email: "dev@example.com" },
      repos: repos.map((repo) => ({ repo, dir: `repos/${repo}`, clone: true })),
      timeoutSeconds: 30,
    };
    const first = await gitSync(ctx, req);
    expect(first.repos.map((r) => ({ repo: r.repo, status: r.status, branch: r.branch }))).toEqual(
      repos.map((repo) => ({ repo, status: "cloned", branch: "main" })),
    );
    // Second sync updates all 4 checkouts in parallel and returns exact order + head + defaultBranch.
    const second = await gitSync(ctx, req);
    expect(second.repos.map((r) => r.repo)).toEqual(repos);
    for (const r of second.repos) {
      expect(r.status).toBe("updated");
      expect(r.branch).toBe("main");
      expect(r.defaultBranch).toBe("main");
      expect(r.head).toMatch(/^[0-9a-f]{7,}$/);
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "tasks.ts buffers hostedOutput asynchronously and drains all lines cleanly before hostedExit",
  async () => {
    const dir = tempDir("w22-tasks-");
    const agent = { id: "0193aaaa-0000-7000-8000-000000000002", handle: "dev", name: "Dev" };
    const taskId = "0193aaaa-0000-7000-8000-000000000099";
    const tasks = new TaskManager({
      root: path.join(dir, "tasks"),
      workspaceReal: path.join(dir, "ws"),
      agentFolder: async () => path.join(dir, "ws"),
      watchMs: 50,
    });
    mkdirSync(path.join(dir, "ws"), { recursive: true });
    closers.push(() => tasks.close());
    await tasks.init();
    await tasks.start(agent, { taskId, executor: "claude", prompt: "go", account: "acc-1" }, undefined, {
      kind: "hosted",
    });

    for (let i = 0; i < 250; i++) {
      tasks.hostedOutput(
        taskId,
        "stdout",
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `line-${i}` }] } }),
      );
    }
    tasks.hostedOutput(taskId, "stderr", "warn-1");
    // Before flush completes, async output() must flush and see the latest lines.
    const mid = await tasks.output(agent, taskId, 5);
    expect(mid.lines.at(-1)).toBe("warn-1");
    expect(mid.lines).toContain("line-249");

    tasks.hostedOutput(taskId, "stdout", JSON.stringify({ type: "result", session_id: "s1", result: "finished-ok" }));
    tasks.hostedExit(taskId, { exitCode: 0, signal: null, reason: null });
    // Late output after hostedExit must be ignored.
    tasks.hostedOutput(taskId, "stdout", "late-ignored");

    const stdoutLog = readFileSync(path.join(dir, "tasks", taskId, "stdout.log"), "utf8");
    expect(stdoutLog).toContain("line-0");
    expect(stdoutLog).toContain("line-249");
    expect(stdoutLog).toContain("finished-ok");
    expect(stdoutLog).not.toContain("late-ignored");
  },
);

test("brain.ts coalesces reasoning_delta bursts and flushes in strict order before text_delta and done", async () => {
  let lineHandler: ((line: string) => void) | null = null;
  const parser = new ClaudeStreamParser();
  const written: string[] = [];
  const fakeProc = {
    parser,
    exited: false,
    initSeen: true,
    personRequests: 0,
    capabilities: {},
    turn: null,
    onLine: (fn: ((line: string) => void) | null) => {
      lineHandler = fn;
    },
    onExit: () => () => {},
    write: (line: string) => {
      written.push(line);
      // Emit 50 rapid thinking_delta frames, then 1 text_delta, then a final result.
      queueMicrotask(() => {
        for (let i = 0; i < 50; i++) {
          lineHandler?.(
            JSON.stringify({
              type: "stream_event",
              event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: `t${i} ` } },
            }),
          );
        }
        lineHandler?.(
          JSON.stringify({
            type: "stream_event",
            event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "final answer" } },
          }),
        );
        lineHandler?.(
          JSON.stringify({
            type: "result",
            subtype: "success",
            session_id: "s-1",
            result: "final answer",
          }),
        );
      });
    },
    kill: () => {},
  } as unknown as ClaudeProcess;

  const events: { type: string; text?: string }[] = [];
  const out = await runTurnOnProcess(fakeProc, "think hard", {
    deltaMs: 50,
    emit: (e) => events.push(e as { type: string; text?: string }),
  });
  expect(out.final).toMatchObject({ type: "done", text: "final answer" });
  const reasoning = events.filter((e) => e.type === "reasoning_delta");
  // 50 thinking tokens coalesced into 1 reasoning_delta frame before text_delta!
  expect(reasoning).toHaveLength(1);
  expect(reasoning[0]?.text).toBe(Array.from({ length: 50 }, (_, i) => `t${i} `).join(""));
  // Ordering preserved: reasoning_delta strictly precedes text_delta.
  const rIdx = events.findIndex((e) => e.type === "reasoning_delta");
  const tIdx = events.findIndex((e) => e.type === "text_delta");
  expect(rIdx).toBeGreaterThanOrEqual(0);
  expect(tIdx).toBeGreaterThan(rIdx);

  // Verify the other 3 brain adapters also wire reasoning_delta coalescing + flush before non-reasoning events.
  for (const file of ["brain-codex-app.ts", "brain-opencode.ts", "brain-antigravity-acp.ts"]) {
    const src = readFileSync(path.join(ROOT, "apps/server/runner", file), "utf8");
    expect(src).toContain("flushReasoning");
    expect(src).toContain("reasoningBuf");
  }
});

test("runner desktop PNG and .b64 assets are optimized and stay byte-exact", () => {
  expect(LOOK_VERSION).toBe(13);
  const assetsDir = path.join(ROOT, "apps/server/runner/assets");
  let totalB64 = 0;
  for (const name of ["desktop-wallpaper", "desktop-mark", "desktop-browser", "desktop-files", "desktop-terminal"]) {
    const png = readFileSync(path.join(assetsDir, `${name}.png`));
    const b64 = readFileSync(path.join(assetsDir, `${name}.png.b64`), "utf8");
    expect(Buffer.from(b64, "base64").equals(png)).toBe(true);
    totalB64 += b64.length;
  }
  // Was 133,044 B; optimized assets stay well under 50 KB total in runner JS bundle.
  expect(totalB64).toBeLessThan(50_000);
});

test("brand-text leaf decouples packages/cli doug.js from packages/setup/src/lib.ts and locale catalogs", async () => {
  expect(BRAND_NAME).toBe(LIB_BRAND_NAME);
  expect(brandText("agentes.chat and https://agentes.chat/docs")).toBe(
    libBrandText("agentes.chat and https://agentes.chat/docs"),
  );
  expect(brandText("Use agentes.chat today")).toBe("Use DougBot today");

  const outdir = tempDir("w22-doug-cli-");
  const built = await Bun.build({
    entrypoints: [path.join(ROOT, "packages/cli/src/index.ts")],
    target: "node",
    banner: "#!/usr/bin/env node",
    outdir,
    naming: "doug.js",
    minify: true,
    metafile: true,
  });
  expect(built.success).toBe(true);
  const inputs = Object.keys(built.metafile?.inputs ?? {});
  expect(inputs.some((p) => p.endsWith("packages/setup/src/lib.ts"))).toBe(false);
  expect(inputs.some((p) => p.includes("/uqr/"))).toBe(false);
  expect(inputs.some((p) => p.endsWith("packages/setup/src/brand-text.ts"))).toBe(true);
  const size = readFileSync(path.join(outdir, "doug.js")).length;
  // Was 157.4 KB unmin / 117.4 KB min with lib.ts leaked; now ~69 KB.
  expect(size).toBeLessThan(85 * 1024);
});
