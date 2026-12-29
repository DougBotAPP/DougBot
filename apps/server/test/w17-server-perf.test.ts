import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testConfig } from "@dougbot/config";
import { countQueries, type Database } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  createLocalKeyWrapper,
  type DougTeamTexts,
  dougTeamTexts,
  dougTextsState,
  enableCaches,
  houseKeyStore,
  sealHouseBundle,
  setDougTeamTexts,
  setDougTeamTrouble,
} from "@dougbot/engine";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { appAddress } from "../src/apps-site/address";
import { createClientVitals } from "../src/client-vitals";
import { unlockDougTextsThroughRelay } from "../src/doug-texts-unlock";
import { createFirecrawlLocal, firecrawlLocalEnv } from "../src/firecrawl-local/driver";
import { googleRelayOrigin } from "../src/google-relay-sign-in";
import { csvResponse } from "../src/http/csv-response";
import { errorPageHtml, errorPages, pageLocale } from "../src/http/error-page";
import { createLogger } from "../src/logger";
import { isAppLink } from "../src/phone-browser-sign-in";
import { installMode } from "../src/telemetry";
import { browser, createTestServer, signUp, type TestServer } from "./harness";

const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  enableCaches(false);
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("landing.ts firstRun cache and query fast-path", () => {
  test("never caches firstRun=true, caches firstRun=false with 0 DB queries when caches are enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doug-landing-perf-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    await Bun.write(join(dir, "index.html"), "<html>workspace</html>");
    await Bun.write(join(dir, ".landing/en.html"), "welcome-en");
    await Bun.write(join(dir, ".landing/pt-BR.html"), "welcome-pt-BR");

    const server: TestServer = await createTestServer();
    cleanups.push(() => server.close());

    const app = createApp({
      edition: "selfhost",
      version: "test",
      modules: [],
      pingDatabase: async () => {},
      webDir: dir,
      services: {
        db: server.db,
        auth: server.auth,
        adapters: server.adapters,
        config: { ...server.config, LANDING_PAGE: true },
      },
    });

    enableCaches(true);
    // 0 users: firstRun is true and must NOT be cached.
    expect(await (await app.request("/")).text()).toContain("workspace");

    // Sign up first account: next request must immediately switch to landing page.
    const visitor = browser(server);
    await signUp(visitor, "first@example.org");
    expect(await (await app.request("/")).text()).toBe("welcome-en");

    // Warm hit: firstRun=false is cached -> 0 DB queries for GET / and concurrent GET / requests.
    const warm = await countQueries(async () => {
      const [a, b] = await Promise.all([app.request("/"), app.request("/?lang=pt-BR#top")]);
      return [await a.text(), await b.text()] as const;
    });
    expect(warm.queries).toBe(0);
    expect(warm.result).toEqual(["welcome-en", "welcome-pt-BR"]);

    // Bypass query keys and Electron UA (case-insensitive) still bypass to the workspace app.
    expect(await (await app.request("/?open=abc#frag")).text()).toContain("workspace");
    const electronRes = await app.request("/", { headers: { "user-agent": "electron/33.0" } });
    expect(await electronRes.text()).toContain("workspace");
  });
});

describe("doug-texts-unlock.ts kept-key fast confirmation", () => {
  test("skips duplicate decrypt, DB sync, and kept.save when relay confirms the same key", async () => {
    const database: { db: Database; close: () => Promise<void> } = await createTestDatabase();
    cleanups.push(() => database.close());

    const savedTexts = dougTeamTexts() as DougTeamTexts;
    const dir = await mkdtemp(join(tmpdir(), "doug-unlock-perf-"));
    cleanups.push(async () => {
      setDougTeamTrouble(null);
      setDougTeamTexts(savedTexts);
      await rm(dir, { recursive: true, force: true });
    });

    const KEY = "a".repeat(64);
    const ORG = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    const source = join(dir, "doug-team-texts.enc");
    await writeFile(source, sealHouseBundle(savedTexts, KEY));

    const wrapper = createLocalKeyWrapper("test-secret-for-kept-key-confirmation-1234");
    const baseStore = houseKeyStore(database.db, () => [wrapper]);
    await baseStore.save(KEY);

    let saveCalls = 0;
    const trackedStore = {
      get: () => baseStore.get(),
      save: async (k: string) => {
        saveCalls++;
        return baseStore.save(k);
      },
      forget: () => baseStore.forget(),
    };

    const relayAnswer = Promise.withResolvers<Response>();
    setDougTeamTexts(null);
    setDougTeamTrouble(null);
    const unlock = unlockDougTextsThroughRelay({
      source,
      relay: { request: () => relayAnswer.promise },
      org: async () => ORG,
      db: database.db,
      kept: trackedStore,
      log: createLogger("error"),
      retryMs: 60_000,
    });
    cleanups.push(() => unlock.stop());

    // Wait until openWithKept finishes opening the texts.
    for (let i = 0; i < 400 && dougTextsState()?.state !== "ready"; i++) await Bun.sleep(5);
    expect(dougTextsState()).toEqual({ state: "ready" });

    // Confirm with the exact same key: must run 0 DB queries and 0 kept.save() calls.
    const confirmed = await countQueries(async () => {
      relayAnswer.resolve(new Response(JSON.stringify({ key: KEY }), { status: 200 }));
      await unlock.first;
    });
    expect(confirmed.queries).toBe(0);
    expect(saveCalls).toBe(0);
    expect(dougTextsState()).toEqual({ state: "ready" });
  });

  test("fromRelay skips duplicate decrypt on identical bundle+key and re-opens when bundle updates", async () => {
    const database: { db: Database; close: () => Promise<void> } = await createTestDatabase();
    cleanups.push(() => database.close());

    const savedTexts = dougTeamTexts() as DougTeamTexts;
    const dir = await mkdtemp(join(tmpdir(), "doug-unlock-relay-perf-"));
    cleanups.push(async () => {
      setDougTeamTrouble(null);
      setDougTeamTexts(savedTexts);
      await rm(dir, { recursive: true, force: true });
    });

    const KEY = "b".repeat(64);
    const ORG = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    const keepIn = join(dir, ".house");
    const bundleV1 = sealHouseBundle(savedTexts, KEY);
    const updatedTexts: DougTeamTexts = {
      ...savedTexts,
      agents: { ...savedTexts.agents, doug: `${savedTexts.agents.doug ?? "doug"}\n# v2` },
    };
    const bundleV2 = sealHouseBundle(updatedTexts, KEY);

    const wrapper = createLocalKeyWrapper("test-secret-for-from-relay-bundle-123456");
    const store = houseKeyStore(database.db, () => [wrapper]);
    await store.save(KEY);
    await Bun.write(join(keepIn, "doug-team-texts.enc"), bundleV1);

    // 1) Identical bundle + identical key -> 0 extra DB queries after kept boot.
    const bundleGate = Promise.withResolvers<Response>();
    setDougTeamTexts(null);
    setDougTeamTrouble(null);
    const u1 = unlockDougTextsThroughRelay({
      source: { fromRelay: true, keepIn },
      relay: {
        request: async (path) => {
          if (path === "craft/bundle") return bundleGate.promise;
          return new Response(JSON.stringify({ key: KEY }), { status: 200 });
        },
      },
      org: async () => ORG,
      db: database.db,
      kept: store,
      log: createLogger("error"),
      retryMs: 60_000,
    });
    cleanups.push(() => u1.stop());
    for (let i = 0; i < 400 && dougTextsState()?.state !== "ready"; i++) await Bun.sleep(5);
    const sameRes = await countQueries(async () => {
      bundleGate.resolve(new Response(bundleV1, { status: 200 }));
      await u1.first;
    });
    expect(sameRes.queries).toBe(0);
    expect(dougTeamTexts()?.agents.doug).toBe(savedTexts.agents.doug);

    // 2) Updated bundle with same key -> MUST decrypt and replace in-memory texts.
    setDougTeamTexts(null);
    setDougTeamTrouble(null);
    const u2 = unlockDougTextsThroughRelay({
      source: { fromRelay: true, keepIn },
      relay: {
        request: async (path) => {
          if (path === "craft/bundle") return new Response(bundleV2, { status: 200 });
          return new Response(JSON.stringify({ key: KEY }), { status: 200 });
        },
      },
      org: async () => ORG,
      db: database.db,
      kept: store,
      log: createLogger("error"),
      retryMs: 60_000,
    });
    cleanups.push(() => u2.stop());
    await u2.first;
    expect(dougTeamTexts()?.agents.doug).toBe(updatedTexts.agents.doug);
  });
});

describe("csv-response.ts content-encoding negotiation", () => {
  const bigCsv = [
    "name,notes,amount",
    ...Array.from({ length: 200 }, (_, i) => `Relatório ${i},"Texto com acentuação e vírgula, linha ${i}",${i * 10}`),
  ].join("\n");
  const smallCsv = "a,b\n1,2\n";

  const makeApp = (payload: string, extra?: Record<string, string>) => {
    const app = new Hono();
    app.get("/export.csv", (c) => csvResponse(c, payload, 'attachment; filename="test.csv"', extra));
    return app;
  };

  test("serves raw UTF-8 when Accept-Encoding is absent or payload is below 1024 bytes", async () => {
    const raw = await makeApp(bigCsv).request("/export.csv");
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-encoding")).toBeNull();
    expect(raw.headers.get("vary")).toBe("Accept-Encoding");
    expect(raw.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(await raw.text()).toBe(bigCsv);

    const small = await makeApp(smallCsv, { "Cache-Control": "no-store" }).request("/export.csv", {
      headers: { "accept-encoding": "zstd, gzip" },
    });
    expect(small.headers.get("content-encoding")).toBeNull();
    expect(small.headers.get("cache-control")).toBe("no-store");
    expect(await small.text()).toBe(smallCsv);
  });

  test("compresses large CSV with zstd or gzip according to Accept-Encoding and round-trips UTF-8", async () => {
    const app = makeApp(bigCsv);

    const zstdRes = await app.request("/export.csv", { headers: { "accept-encoding": "gzip, zstd" } });
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    expect(zstdRes.headers.get("vary")).toBe("Accept-Encoding");
    const zstdBytes = new Uint8Array(await zstdRes.arrayBuffer());
    expect(zstdBytes.byteLength).toBeLessThan(Buffer.byteLength(bigCsv, "utf8") / 5);
    expect(Buffer.from(Bun.zstdDecompressSync(zstdBytes)).toString("utf8")).toBe(bigCsv);

    const gzipRes = await app.request("/export.csv", { headers: { "accept-encoding": "zstd;q=0, gzip;q=0.8" } });
    expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
    const gzipBytes = new Uint8Array(await gzipRes.arrayBuffer());
    expect(gzipBytes.byteLength).toBeLessThan(Buffer.byteLength(bigCsv, "utf8") / 3);
    expect(Buffer.from(Bun.gunzipSync(gzipBytes)).toString("utf8")).toBe(bigCsv);

    const forbidden = await app.request("/export.csv", { headers: { "accept-encoding": "zstd;q=0, gzip;q=0" } });
    expect(forbidden.headers.get("content-encoding")).toBeNull();
    expect(await forbidden.text()).toBe(bigCsv);
  });
});

describe("client-vitals.ts quickselect parity", () => {
  const referenceStat = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
    return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] as number };
  };

  test("matches full sort exactly across edge cases, duplicates, and KEPT=2000 buckets", () => {
    const cases: number[][] = [
      [42],
      [500, 100],
      [100, 500],
      [7, 7, 7, 7, 7],
      [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
      Array.from({ length: 100 }, (_, i) => i % 5),
      Array.from({ length: 2000 }, (_, i) => ((i * 7919) % 10_000) * 1.25),
    ];
    for (const samples of cases) {
      const vitals = createClientVitals();
      for (const value of samples) {
        vitals.add({ platform: "web", coldStartMs: value, startup: { build: "1.0", readyMs: value } });
      }
      expect(vitals.take()?.web?.coldStartMs).toEqual(referenceStat(samples));
      expect(vitals.takeStartups()[0]?.measures.readyMs).toEqual(referenceStat(samples));
    }
  });
});

describe("error-page.ts fast pageLocale, template cache, and lazy errorPages", () => {
  test("pageLocale preserves saved > cookie > accept-language > en precedence", () => {
    const ctx = (saved?: string | null, cookie?: string, acceptLanguage?: string) =>
      ({
        var: saved !== undefined ? { user: { locale: saved } } : {},
        req: {
          header: (name: string) =>
            name === "cookie" ? cookie : name === "accept-language" ? acceptLanguage : undefined,
        },
      }) as never;

    expect(pageLocale(ctx("pt-BR", "agentes_locale=en", "ja"))).toBe("pt-BR");
    // Non-canonical saved locale still takes precedence over cookie!
    expect(pageLocale(ctx("pt", "agentes_locale=en", "ja"))).toBe("pt-BR");
    expect(pageLocale(ctx(null, "foo=1; agentes_locale=es; bar=2", "ja"))).toBe("es");
    expect(pageLocale(ctx(undefined, "foo=1; bar=2", "ja,en;q=0.8"))).toBe("ja");
    expect(pageLocale(ctx(undefined, undefined, undefined))).toBe("en");
  });

  test("errorPageHtml escapes dynamic action/errorId while reusing cached templates", () => {
    const html1 = errorPageHtml({
      cause: "server",
      locale: "en",
      action: 'https://x.test/?a=1&b="2"',
      errorId: "<req&1>",
    });
    const html2 = errorPageHtml({
      cause: "server",
      locale: "en",
      action: "https://x.test/plain",
    });
    expect(html1).toContain('href="https://x.test/?a=1&amp;b=&quot;2&quot;"');
    expect(html1).toContain("&lt;req&amp;1&gt;");
    expect(html2).toContain('href="https://x.test/plain"');
    expect(html2).not.toContain('<p class="id">');
  });

  test("errorPages middleware handles signIn query preservation and 404 link fallback", async () => {
    const app = new Hono();
    app.use("/api/*", errorPages("https://app.example/"));
    app.get("/api/app/x", (c) => c.json({ error: { code: "unauthorized" } }, 401));
    app.get("/api/app/y", (c) => c.json({ error: { code: "not_found" } }, 404));

    const headers = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "text/html" };
    const r401 = await app.request("/api/app/x?foo=bar", { headers });
    expect(r401.status).toBe(401);
    expect(await r401.text()).toContain("redirect=%2Fapi%2Fapp%2Fx%3Ffoo%3Dbar");

    const r404 = await app.request("/api/app/y", { headers });
    expect(r404.status).toBe(404);
    expect(await r404.text()).toContain('href="https://app.example/"');
  });
});

describe("small server hot-path helpers", () => {
  test("telemetry installMode is lazy and caches process container detection", () => {
    expect(installMode({ INSTALL_MODE: "docker" })).toBe("docker");
    expect(installMode({ INSTALL_MODE: "native" })).toBe("native");
    expect(installMode({}, true)).toBe("docker");
    expect(installMode({}, false)).toBe("native");
    const detected = installMode({});
    expect(detected === "docker" || detected === "native").toBe(true);
    expect(installMode({})).toBe(detected);
  });

  test("firecrawlLocalEnv filters Windows keys case-insensitively and detects instant exit rapidly", async () => {
    const env = firecrawlLocalEnv(
      { chrome: null, cloud: "off" },
      {
        platform: "win32",
        tmp: "C:\\Temp",
        env: {
          DATABASE_URL: "secret",
          SystemRoot: "C:\\Old",
          SYSTEMROOT: "C:\\Windows",
          windir: "C:\\Windows",
          ComSpec: "",
          PATHEXT: ".EXE",
          Path: "C:\\bin",
        },
      },
    );
    expect(env.SYSTEMROOT).toBe("C:\\Windows");
    expect(env.WINDIR).toBe("C:\\Windows");
    expect(env.PATHEXT).toBe(".EXE");
    expect(env.COMSPEC).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "fc-crash-perf-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "exit1");
    writeFileSync(bin, "#!/bin/sh\nexit 1\n");
    chmodSync(bin, 0o755);

    const t0 = performance.now();
    await expect(
      createFirecrawlLocal({ bin, chrome: null, port: 0, cloud: "off", log: createLogger("error") }),
    ).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(1500);
  });

  test("googleRelayOrigin caches repeated lookups and tracks config changes", () => {
    const cfg1 = testConfig({ PUBLIC_URL: "https://a.example", GOOGLE_RELAY_URL: "https://dougbot.app" });
    const cfg2 = testConfig({ PUBLIC_URL: "https://b.example", GOOGLE_RELAY_URL: "https://relay.example" });
    const cfgSame = testConfig({ PUBLIC_URL: "https://dougbot.app", GOOGLE_RELAY_URL: "https://dougbot.app" });
    expect(googleRelayOrigin(cfg1)).toBe("https://dougbot.app");
    expect(googleRelayOrigin(cfg1)).toBe("https://dougbot.app");
    expect(googleRelayOrigin(cfg2)).toBe("https://relay.example");
    expect(googleRelayOrigin(cfgSame)).toBeNull();
    expect(googleRelayOrigin(testConfig({ PUBLIC_URL: "http://localhost:3000" }))).toBeNull();
  });

  test("isAppLink fast-rejects web URLs and relative paths while allowing trusted custom schemes", () => {
    const trusted = { isTrustedOrigin: (u: string) => u.startsWith("dougbot://") || u.startsWith("hello://") };
    expect(isAppLink(trusted, "https://dougbot.app/onboarding")).toBe(false);
    expect(isAppLink(trusted, "http://localhost:3000/")).toBe(false);
    expect(isAppLink(trusted, "HTTPS://DOUGBOT.APP/x")).toBe(false);
    expect(isAppLink(trusted, "HTTP://example.com")).toBe(false);
    expect(isAppLink(trusted, "/org/start")).toBe(false);
    expect(isAppLink(trusted, "")).toBe(false);
    expect(isAppLink(trusted, null)).toBe(false);
    expect(isAppLink(trusted, "dougbot://auth/callback")).toBe(true);
    expect(isAppLink(trusted, "hello://app/callback")).toBe(true);
    expect(isAppLink(trusted, "evil://callback")).toBe(false);
  });

  test("appAddress caches PUBLIC_URL parsing and updates when PUBLIC_URL changes", () => {
    const httpsAddr = appAddress({ PUBLIC_URL: "https://team.example:8443/prefix" }, "sales");
    expect(httpsAddr).toEqual({
      mode: "subpath",
      origin: "https://team.example:8443",
      base: "/a/sales",
      url: "https://team.example:8443/a/sales/",
      cookies: {
        session: "doug_app_sales",
        state: "doug_app_state_sales",
        attributes: "Path=/a/sales; HttpOnly; SameSite=Lax; Secure",
      },
    });
    const cachedAddr = appAddress({ PUBLIC_URL: "https://team.example:8443/prefix" }, "crm");
    expect(cachedAddr.origin).toBe("https://team.example:8443");
    expect(cachedAddr.cookies.attributes).toContain("; Secure");

    const httpAddr = appAddress({ PUBLIC_URL: "http://localhost:3000" }, "crm");
    expect(httpAddr.origin).toBe("http://localhost:3000");
    expect(httpAddr.cookies.attributes).not.toContain("Secure");
    expect(() => appAddress({ PUBLIC_URL: "" }, "crm")).toThrow();
  });

  test("Bun.CryptoHasher sha256 matches node:crypto sha256", () => {
    for (const input of ["hw_tok_123", "203.0.113.42", "ação-utf8-✓"]) {
      expect(new Bun.CryptoHasher("sha256").update(input).digest("hex").slice(0, 16)).toBe(
        createHash("sha256").update(input).digest("hex").slice(0, 16),
      );
    }
  });
});

describe("git proxy rawPathname dot-segment safety", () => {
  test("rejects dot-segment traversal outside /api/git/{org}/{conn}/", async () => {
    const server = await createTestServer();
    cleanups.push(() => server.close());
    const org = crypto.randomUUID();
    const conn = crypto.randomUUID();
    const res = await server.app.request(`/api/git/${org}/${conn}/../../other/repo.git/info/refs`);
    expect(res.status).toBe(404);
  });
});
