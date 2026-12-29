import { describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { verifyFiles } from "../scripts/bridge-sig";
import { checkFeed } from "../scripts/check-feed";
import { fileDigest, refreshEntry } from "../scripts/refresh-feed";
import { createCdpClient } from "../scripts/smoke-boot";

const REPO = resolve(import.meta.dir, "../../..");

describe("refresh-feed streaming digest", () => {
  it("matches synchronous SHA-512 digest and byte size across multi-chunk files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "refresh-feed-stream-"));
    try {
      const file = join(dir, "DougBot_1.2.3_arm64.dmg");
      // 1.5 MiB spans multiple 1 MiB stream chunks.
      const payload = Buffer.alloc(1536 * 1024);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
      writeFileSync(file, payload);

      const expectedSha = createHash("sha512").update(payload).digest("base64");
      const streamed = await fileDigest(file);
      expect(streamed).toEqual({ sha512: expectedSha, size: payload.length });

      const feed = `version: 1.2.3\nfiles:\n  - url: DougBot_1.2.3_arm64.dmg\n    sha512: old==\n    size: 1\n`;
      const updated = refreshEntry(feed, "DougBot_1.2.3_arm64.dmg", streamed.sha512, streamed.size);
      expect(updated).toContain(`sha512: ${expectedSha}`);
      expect(updated).toContain(`size: ${payload.length}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check-feed parallel verification", () => {
  it("hashes all entries concurrently while preserving deterministic digest and error order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "check-feed-parallel-"));
    try {
      const files = ["a.dmg", "b.AppImage", "c.zip"];
      const digests: Record<string, string> = {};
      const sizes: Record<string, number> = {};
      for (let i = 0; i < files.length; i++) {
        const name = files[i] as string;
        const buf = Buffer.from(`payload-${i}-${"x".repeat(16_384)}`);
        writeFileSync(join(dir, name), buf);
        digests[name] = createHash("sha512").update(buf).digest("base64");
        sizes[name] = buf.length;
      }
      writeFileSync(join(dir, "c.zip.blockmap"), "map");

      const okYml = join(dir, "latest-ok.yml");
      writeFileSync(
        okYml,
        [
          "version: 1.0.0",
          "files:",
          ...files.map((name) => `  - url: ${name}\n    sha512: ${digests[name]}\n    size: ${sizes[name]}`),
          "path: a.dmg",
          `sha512: ${digests["a.dmg"]}`,
        ].join("\n"),
      );
      const okResult = await checkFeed(okYml, dir, "1.0.0");
      expect(okResult.problems).toEqual([]);
      expect([...okResult.digests.keys()]).toEqual(files);

      const badYml = join(dir, "latest-bad.yml");
      writeFileSync(
        badYml,
        [
          "version: 2.0.0",
          "files:",
          "  - url: missing.dmg",
          "    sha512: nope==",
          "    size: 10",
          "  - url: a.dmg",
          "    sha512: wrong==",
          "    size: 999",
          "path: a.dmg",
          "sha512: wrong-top==",
        ].join("\n"),
      );
      const badResult = await checkFeed(badYml, dir, "1.0.0");
      expect(badResult.problems).toEqual([
        "version 2.0.0, expected 1.0.0",
        `missing.dmg: not in ${dir}`,
        "a.dmg: sha512 differs from the file",
        "a.dmg: size differs",
        "path a.dmg: sha512 differs",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bridge-sig parallel verification", () => {
  it("verifies multiple signed files concurrently and reports results in input order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-sig-parallel-"));
    try {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
      const id = Buffer.from("8242AB275B2B0F7A", "hex");
      const pubkey = Buffer.from(
        `untrusted comment: minisign public key\n${Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")}\n`,
      ).toString("base64");
      const signData = (data: Buffer, comment: string) => {
        const digest = createHash("blake2b512").update(data).digest();
        const signature = sign(null, digest, privateKey);
        const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
        const text =
          `untrusted comment: signature\n` +
          `${Buffer.concat([Buffer.from("ED"), id, signature]).toString("base64")}\n` +
          `trusted comment: ${comment}\n${global.toString("base64")}\n`;
        return Buffer.from(text).toString("base64");
      };

      const goodA = join(dir, "a.bin");
      const badB = join(dir, "b.bin");
      const goodC = join(dir, "c.bin");
      const bufA = Buffer.from("alpha-release");
      const bufB = Buffer.from("beta-release");
      const bufC = Buffer.from("gamma-release");
      writeFileSync(goodA, bufA);
      writeFileSync(`${goodA}.electron.sig`, signData(bufA, "file:a.bin"));
      writeFileSync(badB, bufB);
      writeFileSync(`${badB}.electron.sig`, signData(Buffer.from("tampered"), "file:b.bin"));
      writeFileSync(goodC, bufC);
      writeFileSync(`${goodC}.electron.sig`, signData(bufC, "file:c.bin"));

      const results = await verifyFiles([goodA, badB, goodC], ".electron.sig", pubkey);
      expect(results.map((r) => r.file)).toEqual([goodA, badB, goodC]);
      expect(results[0]).toEqual({ file: goodA, ok: true, comment: "file:a.bin" });
      expect(results[1]?.ok).toBe(false);
      if (results[1] && !results[1].ok) expect(results[1].error).toContain("does not match the file");
      expect(results[2]).toEqual({ file: goodC, ok: true, comment: "file:c.bin" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dmg-art shared SVG body", () => {
  it("produces bit-identical 1x and 2x PNGs when reusing one built SVG body", () => {
    const script = `
      import { createHash } from "node:crypto";
      import { background, buildBackgroundBody } from ${JSON.stringify(join(REPO, "apps/desktop/scripts/dmg-art.ts"))};
      const sha = (buf) => createHash("sha256").update(buf).digest("hex");
      const body = buildBackgroundBody();
      const out = {
        hasCircles: body.includes("<circle "),
        hasPngs: body.includes("data:image/png;base64,"),
        same1x: sha(background(1, body).png()) === sha(background(1).png()),
        same2x: sha(background(2, body).png()) === sha(background(2).png()),
      };
      console.log(JSON.stringify(out));
    `;
    const proc = Bun.spawnSync([process.execPath, "-e", script], { cwd: REPO });
    expect(proc.exitCode).toBe(0);
    const result = JSON.parse(proc.stdout.toString().trim()) as {
      hasCircles: boolean;
      hasPngs: boolean;
      same1x: boolean;
      same2x: boolean;
    };
    expect(result).toEqual({ hasCircles: true, hasPngs: true, same1x: true, same2x: true });
  });
});

describe("persistent CDP WebSocket client", () => {
  it("reuses one WebSocket across sequential/concurrent calls, reconnects on close, and closes on timeout", async () => {
    let connections = 0;
    let closes = 0;
    let mode: "ok" | "drop-after-reply" | "hang" = "ok";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req)) return;
        return new Response("upgrade required", { status: 400 });
      },
      websocket: {
        open() {
          connections += 1;
        },
        close() {
          closes += 1;
        },
        message(ws, raw) {
          const req = JSON.parse(String(raw)) as { id: number; params: { expression: string } };
          if (mode === "hang") return;
          ws.send(JSON.stringify({ id: req.id, result: { result: { value: `eval:${req.params.expression}` } } }));
          if (mode === "drop-after-reply") ws.close();
        },
      },
    });

    const target = { webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/1` };
    const cdp = createCdpClient(120);
    try {
      // 10 sequential calls reuse a single WebSocket connection.
      for (let i = 0; i < 10; i++) {
        expect(await cdp.evaluate(target, `seq-${i}`)).toBe(`eval:seq-${i}`);
      }
      expect(connections).toBe(1);

      // Concurrent calls multiplex over the same open WebSocket.
      const batch = await Promise.all([
        cdp.evaluate(target, "a"),
        cdp.evaluate(target, "b"),
        cdp.evaluate(target, "c"),
      ]);
      expect(batch).toEqual(["eval:a", "eval:b", "eval:c"]);
      expect(connections).toBe(1);

      // Server drops the socket after replying; next evaluate transparently reconnects.
      mode = "drop-after-reply";
      expect(await cdp.evaluate(target, "before-drop")).toBe("eval:before-drop");
      mode = "ok";
      await Bun.sleep(20);
      expect(await cdp.evaluate(target, "after-drop")).toBe("eval:after-drop");
      expect(connections).toBe(2);

      // Timeout resolves "(timed out)" and closes the wedged socket.
      const closesBefore = closes;
      mode = "hang";
      expect(await cdp.evaluate(target, "slow")).toBe("(timed out)");
      await Bun.sleep(30);
      expect(closes).toBeGreaterThan(closesBefore);
    } finally {
      cdp.closeAll();
      await server.stop(true);
    }
  });
});

describe("CI workflow sparse-checkout and gitleaks hygiene", () => {
  function relativeImportsOf(filePath: string): string[] {
    const src = readFileSync(filePath, "utf8");
    const matches = [...src.matchAll(/(?:from|import\()\s*["'](\.[^"']+)["']/g)];
    return matches.map((m) => m[1] as string);
  }

  function sparsePathsOf(workflow: {
    jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, unknown> }> }>;
  }): string[] {
    const out: string[] = [];
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps) {
        if (step.uses?.startsWith("actions/checkout") && typeof step.with?.["sparse-checkout"] === "string") {
          for (const line of step.with["sparse-checkout"].split("\n")) {
            const trimmed = line.trim();
            if (trimmed) out.push(trimmed);
          }
        }
      }
    }
    return out;
  }

  it("collapses windows-setup.yml to 2 runners with sparse-checkout covering all setup-check imports", () => {
    const yml = readFileSync(join(REPO, ".github/workflows/windows-setup.yml"), "utf8");
    const parsed = Bun.YAML.parse(yml) as {
      jobs: {
        setup: {
          strategy: { matrix: Record<string, unknown> };
          steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }>;
        };
      };
    };

    expect(parsed.jobs.setup.strategy.matrix).toEqual({ arch: ["x64", "arm64"] });
    const sparse = sparsePathsOf(parsed);
    expect(sparse).toContain("apps/desktop/scripts");

    const scriptRuns = parsed.jobs.setup.steps.map((s) => s.run ?? "").join("\n");
    expect(scriptRuns).toContain("setup-check.ts 'C:\\DougBotApp\\DougBot.exe'");
    expect(scriptRuns).toContain("--home-name");

    // Verify every relative import from setup-check.ts stays within sparse-checkout dirs.
    const setupPath = join(REPO, "apps/desktop/scripts/setup-check.ts");
    for (const spec of relativeImportsOf(setupPath)) {
      const target = resolve(dirname(setupPath), spec.endsWith(".ts") ? spec : `${spec}.ts`);
      expect(existsSync(target)).toBe(true);
      const rel = target.slice(REPO.length + 1).replaceAll("\\", "/");
      expect(sparse.some((dir) => rel.startsWith(`${dir}/`))).toBe(true);
    }
  });

  it("configures desktop-pointer.yml with sparse-checkout covering all script/pubkey dependencies and parallel curls", () => {
    const yml = readFileSync(join(REPO, ".github/workflows/desktop-pointer.yml"), "utf8");
    const parsed = Bun.YAML.parse(yml) as {
      jobs: {
        pointer: {
          steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }>;
        };
      };
    };

    const sparse = sparsePathsOf(parsed);
    expect(sparse).toContain("apps/desktop/scripts");
    expect(sparse).toContain("apps/desktop/build");

    // Verify parallel downloads in fetch step.
    const fetchStep = parsed.jobs.pointer.steps.find((s) => s.run?.includes("bridge-sig.ts"));
    expect(fetchStep?.run).toContain('"$base/$file" -o "$file" &');
    expect(fetchStep?.run).toContain('"$base/$file.electron.sig" -o "$file.electron.sig" &');
    expect(fetchStep?.run).toContain("wait ");

    // Verify all relative imports + pubkey files referenced by bridge-sig, login-check, and pointer-check live in sparse paths.
    for (const relScript of [
      "apps/desktop/scripts/bridge-sig.ts",
      "apps/desktop/scripts/login-check.ts",
      "apps/desktop/scripts/pointer-check.ts",
    ]) {
      const full = join(REPO, relScript);
      for (const spec of relativeImportsOf(full)) {
        const candidate = resolve(dirname(full), spec.endsWith(".ts") ? spec : `${spec}.ts`);
        expect(existsSync(candidate)).toBe(true);
        const rel = candidate.slice(REPO.length + 1).replaceAll("\\", "/");
        expect(sparse.some((dir) => rel.startsWith(`${dir}/`))).toBe(true);
      }
    }
    for (const relAsset of [
      "apps/desktop/build/electron-release.pubkey",
      "apps/desktop/build/tauri-updater.pubkey",
      "apps/desktop/scripts/pointer-check.ps1",
    ]) {
      expect(existsSync(join(REPO, relAsset))).toBe(true);
      expect(sparse.some((dir) => relAsset.startsWith(`${dir}/`))).toBe(true);
    }
  });

  it("keeps .gitleaks.toml valid TOML with no duplicate extension manifest allowlist", () => {
    const raw = readFileSync(join(REPO, ".gitleaks.toml"), "utf8");
    const parsed = Bun.TOML.parse(raw) as { allowlists: Array<{ paths?: string[] }> };
    const manifestRules = parsed.allowlists.filter((a) =>
      (a.paths ?? []).some((p) => p.includes("apps/extension/static/manifest")),
    );
    expect(manifestRules).toHaveLength(1);
  });
});
