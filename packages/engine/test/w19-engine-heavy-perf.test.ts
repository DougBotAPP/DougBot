import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countQueries } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  capabilityKeys,
  createArtifact,
  createLocalKeyWrapper,
  describeCapabilities,
  guidanceForTools,
  houseKeyStore,
  listAppErrors,
  loadDougTeamTexts,
  openHouseBundle,
  openHouseBundleAsync,
  presentTools,
  recordAppError,
  SealedBundleError,
  saveLocalApp,
  sealHouseBundle,
  summarizeGrants,
  summarizeScopes,
  type ToolDefinition,
  textsOfFolder,
} from "../src";
import { matchesVideoFrameCraft } from "../src/default-knowledge/video-frame-craft";
import { matchesWebScraping } from "../src/default-knowledge/web-scraping";
import { dougTeamTextsOfBytes } from "../src/doug-team/texts-load";
import { wordsFor } from "../src/email/words";
import { plural } from "../src/email/words/plural";
import { cnpjOf, cnpjsIn, cnpjText, isCnpj } from "../src/people/cnpj";
import { bodyOf, createShared, createTurns, jsonOf } from "../src/people/http";
import { createRegister } from "../src/people/register";
import { TtlCache } from "../src/people/ttl-cache";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const cur = f;
  f = undefined;
  await cur?.close();
});

function makeCnpj(n: number): string {
  const base = `${String(n).padStart(8, "0")}0001`;
  const digit = (d: string) => {
    let sum = 0;
    let w = d.length - 7;
    for (const c of d) {
      sum += Number(c) * w;
      w = w === 2 ? 9 : w - 1;
    }
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  const a = digit(base);
  return `${base}${a}${digit(base + a)}`;
}

describe("capabilities fast paths", () => {
  test("capabilityKeys, summarizeScopes, summarizeGrants, describeCapabilities, and guidanceForTools preserve exact output", () => {
    expect(
      capabilityKeys(["drive:read", "drive:write", "", "custom:abc:read", "custom:def:write", "github:pr"]),
    ).toEqual(["drive", "custom", "github"]);
    expect(summarizeScopes([])).toBe("conversation only");
    expect(summarizeScopes(["drive:write", "issues:read"])).toBe("Files (Drive), without reading them, Issues");
    expect(summarizeScopes(["drive:write", "drive:read", "custom:x:read"])).toBe(
      "Files (Drive), spreadsheets and documents included, Organization tools",
    );
    expect(
      summarizeGrants(
        [
          { scope: "issues:write", connectionLabel: null },
          { scope: "github:pr.read", connectionLabel: null },
          { scope: "connector:*", connectionLabel: "GitHub" },
          { scope: "connector:*", connectionLabel: "Sentry" },
          { scope: "deny:foo", connectionLabel: "Blocked" },
        ],
        ["Linear"],
      ),
    ).toBe("Issues, GitHub, Sentry");
    expect(summarizeGrants([{ scope: "*", connectionLabel: null }], ["Sentry", "GitHub"])).toBe(
      "every tool of the organization (Sentry, GitHub)",
    );

    const tools: ToolDefinition[] = [
      { name: "ask_user", description: "Ask", scope: "", inputSchema: {}, execute: async () => ({ content: "" }) },
      { name: "web_search", description: "Search", scope: "", inputSchema: {}, execute: async () => ({ content: "" }) },
      {
        name: "create_artifact",
        description: "Create",
        scope: "drive:write",
        inputSchema: {},
        execute: async () => ({ content: "" }),
      },
      {
        name: "update_routine",
        description: "Update",
        scope: "schedule:write",
        inputSchema: {},
        execute: async () => ({ content: "" }),
      },
      {
        name: "github_merge_pr",
        description: "Merge",
        scope: "github:pr.merge",
        sensitive: true,
        inputSchema: {},
        execute: async () => ({ content: "" }),
      },
      ...Array.from({ length: 42 }, (_, i) => ({
        name: `asana_item_${i}`,
        description: `Asana ${i}`,
        scope: `custom:asana:${i}`,
        connectionId: "c1",
        connectorLabel: "Asana",
        sensitive: i === 0,
        inputSchema: {},
        execute: async () => ({ content: "" }),
      })),
    ];
    const shown = presentTools(tools);
    const full = describeCapabilities(shown, [{ label: "Linear", reason: "not enabled" }]);
    expect(full).toContain("- Asana (42 tools): find the one you need");
    expect(full).toContain("1 Asana tools (its search marks them)");
    expect(full).toContain("## Your means");

    const compact = describeCapabilities(
      shown,
      [
        { label: "Slack", reason: "loading", loading: true },
        { label: "Linear", reason: "not enabled" },
      ],
      false,
      { compact: true, personalApps: ["Gmail"] },
    );
    expect(compact).toContain("- Connected apps: Asana, Gmail, Slack");
    expect(compact).toContain("- Linear: not enabled");
    expect(compact).not.toContain("- Slack: loading");

    const failRep = describeCapabilities(shown, [], false, { compact: true, failureReport: true });
    expect(failRep).toContain("Need a person's approval: github_merge_pr, apps' tools taking `why`.");

    const ghGuidance = guidanceForTools(new Set(["github_list_prs"]), false);
    expect(ghGuidance).toHaveLength(1);
    expect(ghGuidance[0]).toContain("GitHub:");
  });
});

describe("local-apps errors lock-free duplicate fast path", () => {
  test("duplicate error burst uses a single UPDATE query with zero transactions, advisory locks, or prune DELETEs", async () => {
    const fx = await setup();
    f = fx;
    const deps = { db: fx.db, pubsub: fx.pubsub, artifacts: fx.artifactDeps };
    const art = await createArtifact(
      fx.artifactDeps,
      { type: "agent", agentId: fx.agent.id, channelId: fx.general.id },
      fx.org.id,
      { title: "ErrApp", channelId: fx.general.id, content: { kind: "html", html: "<p>ok</p>" } },
    );
    const { app } = await saveLocalApp(deps, fx.owner.id, fx.org.id, { artifactId: art.id });
    const hugeMsg = `Error user@example.com token=supersecret12345 ${"x".repeat(20_000)}`;
    const hugeStack = `Bearer secretjwt999\n${"at fn (app.js:1:1)\n".repeat(1500)}`;

    // First insert takes the locked insert+prune path.
    await recordAppError(deps, fx.org.id, app.id, { rev: 1, releaseN: 1, message: hugeMsg, stack: hugeStack });

    // 10 duplicate hits each run strictly 1 SQL query (fast-path UPDATE RETURNING id).
    const dup = await countQueries(async () => {
      for (let i = 0; i < 10; i++) {
        await recordAppError(deps, fx.org.id, app.id, { rev: 1, releaseN: 1, message: hugeMsg, stack: hugeStack });
      }
    });
    expect(dup.queries).toBe(10);

    const rows = await listAppErrors(deps, fx.owner.id, fx.org.id, app.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.occurrences).toBe(11);
    expect(rows[0]?.message.length).toBeLessThanOrEqual(512);
    expect((rows[0]?.stack ?? "").length).toBeLessThanOrEqual(2048);
    expect(JSON.stringify(rows)).not.toMatch(/user@example\.com|supersecret12345|secretjwt999/);
  });
});

describe("people/http bounded streaming, turns, and ref-counted shared work", () => {
  test("bodyOf rejects oversized Content-Length before pulling any chunk, fast-paths single chunk, and honors AbortSignal", async () => {
    let pulls = 0;
    const oversized = new Response(
      new ReadableStream<Uint8Array>({
        pull(ctrl) {
          pulls++;
          ctrl.enqueue(new Uint8Array(2048));
        },
      }),
      { headers: { "content-length": "999999" } },
    );
    await expect(bodyOf(oversized, 1024)).rejects.toThrow("too long an answer");
    expect(pulls).toBe(0);

    // cut: true still reads up to max even if Content-Length exceeds max.
    const cutRes = new Response(new Uint8Array([1, 2, 3, 4, 5, 6]), { headers: { "content-length": "6" } });
    expect([...(await bodyOf(cutRes, 3, { cut: true }))]).toEqual([1, 2, 3]);

    // Multi-chunk cut truncates cleanly to max.
    let i = 0;
    const multi = new Response(
      new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (i++ < 4) ctrl.enqueue(new Uint8Array([i, i + 10]));
          else ctrl.close();
        },
      }),
    );
    expect([...(await bodyOf(multi, 5, { cut: true }))]).toEqual([1, 11, 2, 12, 3]);

    // Single AbortSignal listener cancels a hanging stream immediately.
    const ac = new AbortController();
    const hanging = new Response(new ReadableStream({ start() {} }));
    setTimeout(() => ac.abort(new Error("stop-now")), 10);
    await expect(bodyOf(hanging, 1024, { signal: ac.signal })).rejects.toThrow("stop-now");

    // jsonOf supports optional signal.
    const acJson = new AbortController();
    acJson.abort(new Error("already-aborted"));
    await expect(jsonOf(new Response('{"ok":true}'), 1024, acJson.signal)).rejects.toThrow("already-aborted");
  });

  test("createTurns enforces concurrency with FIFO order and releases aborted waiters", async () => {
    const turns = createTurns(2);
    const order: number[] = [];
    const g0 = Promise.withResolvers<void>();
    const g1 = Promise.withResolvers<void>();
    const p1 = turns(async () => {
      order.push(1);
      await g0.promise;
      return 1;
    });
    const p2 = turns(async () => {
      order.push(2);
      await g1.promise;
      return 2;
    });
    const ac3 = new AbortController();
    const p3 = turns(async () => {
      order.push(3);
      return 3;
    }, ac3.signal);
    const p4 = turns(async () => {
      order.push(4);
      return 4;
    });
    ac3.abort(new Error("waiter-aborted"));
    await expect(p3).rejects.toThrow("waiter-aborted");
    g0.resolve();
    g1.resolve();
    expect(await Promise.all([p1, p2, p4])).toEqual([1, 2, 4]);
    expect(order).toEqual([1, 2, 4]);
  });

  test("createShared ref-counts waiters so work aborts only when every waiter leaves", async () => {
    const shared = createShared<string>();
    const signals: AbortSignal[] = [];
    const gate = Promise.withResolvers<string>();
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = shared(
      "k1",
      (sig) => {
        signals.push(sig);
        return gate.promise;
      },
      ac1.signal,
    );
    const p2 = shared("k1", () => Promise.resolve("unused"), ac2.signal);

    ac1.abort(new Error("caller1-left"));
    await expect(p1).rejects.toThrow("caller1-left");
    // Waiter 2 is still alive -> shared signal stays active.
    expect(signals[0]?.aborted).toBe(false);

    ac2.abort(new Error("caller2-left"));
    await expect(p2).rejects.toThrow("caller2-left");
    // All waiters left -> shared signal aborts immediately.
    expect(signals[0]?.aborted).toBe(true);

    // Subsequent caller starts a fresh job cleanly.
    const fresh = await shared("k1", async (sig) => (sig.aborted ? "bad" : "ok"));
    expect(fresh).toBe("ok");
  });
});

describe("people/register zero-dep cold import, abort propagation, and hedging", () => {
  test("importing people/register.ts does not load ../cache or @dougbot/adapters", () => {
    const proc = Bun.spawnSync(
      [
        "bun",
        "-e",
        'await import("./src/people/register.ts"); console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.includes("adapters") || k.endsWith("/cache.ts"))));',
      ],
      { cwd: join(import.meta.dir, "..") },
    );
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual([]);
  });

  test("TtlCache preserves TTL expiration, max eviction, LRU touch, delete, and clear", () => {
    let t = 1000;
    const cache = new TtlCache<number>(500, 2, () => t);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1); // touches "a"
    cache.set("c", 3); // evicts "b"
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
    t = 1600;
    expect(cache.get("a")).toBeUndefined();
    cache.set("d", 4);
    cache.delete("d");
    expect(cache.get("d")).toBeUndefined();
    cache.set("e", 5);
    cache.clear();
    expect(cache.get("e")).toBeUndefined();
  });

  test("register aborts underlying fetch when all callers abort without blaming the copy, and hedges slow primary", async () => {
    const id = makeCnpj(77);
    const sample = {
      cnpj: id,
      razao_social: "EMPRESA TESTE LTDA",
      nome_fantasia: "TESTE",
      situacao_cadastral: "Ativa",
      descricao_situacao_cadastral: "ATIVA",
      uf: "PR",
      municipio: "CURITIBA",
      QSA: [],
      qsa: [],
    };

    // 1. All callers abort -> fetch signal aborts immediately and copy stays healthy.
    let fetchAborted = false;
    let calls = 0;
    const regAbort = createRegister({
      hedgeMs: 1000,
      fetch: (_url, init) => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              fetchAborted = true;
              reject(init.signal?.reason);
            });
          });
        }
        return Promise.resolve(Response.json(sample));
      },
    });
    const ac = new AbortController();
    const pending = regAbort(id, ac.signal);
    await Bun.sleep(5);
    ac.abort(new Error("gone"));
    await expect(pending).rejects.toThrow("gone");
    expect(fetchAborted).toBe(true);
    // Primary copy was NOT placed in resting cooldown.
    const next = await regAbort(id);
    expect(next?.cnpj).toBe(id);

    // 2. Hedging: slow primary triggers backup after hedgeMs; backup wins and aborts slow primary.
    let primaryAborted = false;
    const urls: string[] = [];
    const regHedge = createRegister({
      hedgeMs: 15,
      fetch: (url, init) => {
        urls.push(url);
        if (url.startsWith("https://api.opencnpj.org/")) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              primaryAborted = true;
              reject(init.signal?.reason);
            });
          });
        }
        return Promise.resolve(Response.json(sample));
      },
    });
    const hedged = await regHedge(id);
    expect(hedged?.cnpj).toBe(id);
    expect(urls.some((u) => u.startsWith("https://api.opencnpj.org/"))).toBe(true);
    expect(urls.some((u) => u.startsWith("https://minhareceita.org/"))).toBe(true);
    expect(primaryAborted).toBe(true);
  });
});

describe("people/cnpj char-code validator and scanner", () => {
  test("validates numeric and alphanumeric CNPJs and scans text with and without slashes", () => {
    const n1 = makeCnpj(42);
    const n2 = makeCnpj(99);
    expect(isCnpj(n1)).toBe(true);
    expect(isCnpj("12ABC34501DE35")).toBe(true);
    expect(isCnpj("12abc34501de35")).toBe(false);
    expect(isCnpj("00000000000000")).toBe(false);
    expect(isCnpj("11111111111111")).toBe(false);
    expect(isCnpj("12ABC34501DE36")).toBe(false);
    expect(isCnpj("12ABC34501DE3A")).toBe(false);
    expect(isCnpj("123")).toBe(false);
    expect(cnpjOf(n1)).toBe(n1);
    expect(cnpjOf(cnpjText(n1))).toBe(n1);
    expect(cnpjOf("12.abc.345/01de-35")).toBe("12ABC34501DE35");
    expect(cnpjsIn(`sem barra ${n1} e ${n2} e repetido ${n1}`)).toEqual([n1, n2]);
    expect(cnpjsIn(`com barra ${cnpjText(n1)} e 12.ABC.345/01DE-35`)).toEqual([n1, "12ABC34501DE35"]);
  });
});

describe("doug-team sealed bundle, async folder load, and house key caching", () => {
  test("sealHouseBundle / openHouseBundle / openHouseBundleAsync / loadDougTeamTexts agree on subviews and errors", async () => {
    const bundle = {
      agents: { ana: "Instruções da Ana" },
      skills: { uma: "Corpo da skill" },
      skillFiles: { uma: { "references/a.md": "linha 1\nlinha 2" } },
    };
    const key = "a".repeat(64);
    const sealed = sealHouseBundle(bundle, key);
    // Test non-zero byteOffset subview.
    const padded = Buffer.concat([Buffer.from("PADDING"), sealed, Buffer.from("TAIL")]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 7, sealed.byteLength);

    expect(openHouseBundle(view, key)).toEqual(bundle);
    expect(await openHouseBundleAsync(view, key)).toEqual(bundle);
    expect(await dougTeamTextsOfBytes(view, { key })).toEqual(bundle);
    await expect(openHouseBundleAsync(view, "b".repeat(64))).rejects.toBeInstanceOf(SealedBundleError);

    const jsonBytes = Buffer.from(JSON.stringify(bundle), "utf8");
    const paddedJson = Buffer.concat([Buffer.from("XXXX"), jsonBytes]);
    const jsonView = new Uint8Array(paddedJson.buffer, paddedJson.byteOffset + 4, jsonBytes.byteLength);
    expect(await dougTeamTextsOfBytes(jsonView, {})).toEqual(bundle);

    // Async folder load parity with sync textsOfFolder, including CRLF normalization.
    const dir = mkdtempSync(join(tmpdir(), "w19-doug-"));
    try {
      mkdirSync(join(dir, "agents"), { recursive: true });
      mkdirSync(join(dir, "skills/uma/references"), { recursive: true });
      writeFileSync(join(dir, "agents/ana.md"), "---\nhandle: ana\n---\nInstruções");
      writeFileSync(join(dir, "skills/uma/SKILL.md"), "Corpo");
      writeFileSync(join(dir, "skills/uma/references/crlf.md"), "um\r\ndois\rtres");
      const syncOut = textsOfFolder(dir);
      const asyncOut = await loadDougTeamTexts(dir);
      expect(asyncOut).toEqual(syncOut);
      expect(asyncOut.skillFiles?.uma?.["references/crlf.md"]).toBe("um\ndois\ntres");
      await expect(loadDougTeamTexts(join(dir, "missing-path"))).rejects.toThrow("DOUG_TEAM_TEXTS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("houseKeyStore caches opened/saved keys, invalidates on forget and primary KeyWrapper reference changes", async () => {
    const db = await createTestDatabase();
    try {
      let currentWrappers = [createLocalKeyWrapper("first-installation-secret-0123456789")];
      const store = houseKeyStore(db.db, () => currentWrappers);
      expect(await store.get()).toBeNull();

      await store.save("k".repeat(64));

      // Repeated gets and identical saves execute 0 DB queries.
      const hit = await countQueries(async () => {
        for (let i = 0; i < 10; i++) expect(await store.get()).toBe("k".repeat(64));
        await store.save("k".repeat(64));
      });
      expect(hit.queries).toBe(0);

      // Swapping primary wrapper to a different object with the same id ("local") invalidates cache.
      currentWrappers = [createLocalKeyWrapper("different-secret-same-local-id-98765")];
      expect(await store.get()).toBeNull();

      // Restoring the original wrapper re-reads from DB and re-populates cache.
      currentWrappers = [createLocalKeyWrapper("first-installation-secret-0123456789")];
      expect(await store.get()).toBe("k".repeat(64));

      // Forget clears cache and row.
      await store.forget();
      expect(await store.get()).toBeNull();
    } finally {
      await db.close();
    }
  });
});

describe("default-knowledge matcher parity", () => {
  test("video-frame-craft handles single-line, multi-line, cross-line motion blur, and film/scene/production edge cases", () => {
    expect(matchesVideoFrameCraft("edita esse vídeo")).toBe(true);
    expect(matchesVideoFrameCraft("gera um vídeo promo dos nossos óculos")).toBe(false);
    expect(matchesVideoFrameCraft("linha 1\ngera um vídeo promo\nedita o reel agora")).toBe(true);
    expect(matchesVideoFrameCraft("texto com motion\nblur separado em duas linhas")).toBe(false);
    expect(matchesVideoFrameCraft("texto com motion\nblur separado\nedita o vídeo")).toBe(true);
    expect(matchesVideoFrameCraft("revisa o documento\nqual é o filme?")).toBe(false);
    expect(matchesVideoFrameCraft("revisa o filme e ajusta a cor")).toBe(true);
    expect(matchesVideoFrameCraft("revisar trechos por cenas")).toBe(true);
    expect(matchesVideoFrameCraft("revisar trechos\npor cenas")).toBe(false);
    expect(matchesVideoFrameCraft("linha normal\n".repeat(40))).toBe(false);
  });

  test("web-scraping caches web target checks and matches all trigger classes identically", () => {
    expect(matchesWebScraping("o cookie _abck expira")).toBe(true);
    expect(matchesWebScraping("tem __NEXT_DATA__ no html")).toBe(true);
    expect(matchesWebScraping("faz deploy no cloudflare")).toBe(false);
    expect(matchesWebScraping("site dando 403 cloudflare")).toBe(true);
    expect(matchesWebScraping("cloudflare bloqueando https://loja.example")).toBe(true);
    expect(matchesWebScraping("receita com raspa de limão")).toBe(false);
    expect(matchesWebScraping("raspa os preços da loja")).toBe(true);
    expect(matchesWebScraping("raspa https://loja.example")).toBe(true);
    expect(matchesWebScraping("faz o deploy no cloudflare com raspa de limão e baixar arquivo")).toBe(false);
    expect(matchesWebScraping("extrai dados de https://loja.example")).toBe(true);
  });
});

describe("email words cached plural rules", () => {
  test("cached plural matches Intl.PluralRules across locales and zero overrides", () => {
    expect(plural("en", 0, { zero: "none", one: "1 item", other: "many" })).toBe("none");
    expect(plural("en", 1, { one: "1 item", other: "many" })).toBe("1 item");
    expect(plural("en", 2, { one: "1 item", other: "many" })).toBe("many");
    expect(plural("pl", 2, { one: "1", few: "few", many: "many", other: "other" })).toBe("few");
    expect(plural("pl", 5, { one: "1", few: "few", many: "many", other: "other" })).toBe("many");
    expect(plural("ru", 21, { one: "one", few: "few", many: "many", other: "other" })).toBe("one");
    expect(plural("ru", 22, { one: "one", few: "few", many: "many", other: "other" })).toBe("few");
    expect(plural("ru", 25, { one: "one", few: "few", many: "many", other: "other" })).toBe("many");
    for (const loc of ["en", "pt-BR", "de", "es", "fr", "it", "nl", "pl", "ru", "tr"] as const) {
      const w = wordsFor(loc);
      expect(w.digest.subject(1)).toBeTruthy();
      expect(w.digest.subject(5)).toBeTruthy();
    }
  });
});

describe("local-apps starter HTML optimizations and syntax", () => {
  test("all four starter scripts parse cleanly and retain optimized hot paths", async () => {
    const dir = join(import.meta.dir, "../src/local-apps/starters");
    const fleet = await Bun.file(join(dir, "fleet.html")).text();
    const cohorts = await Bun.file(join(dir, "cohorts.html")).text();
    const bigtable = await Bun.file(join(dir, "bigtable.html")).text();
    const ledger = await Bun.file(join(dir, "ledger.html")).text();

    for (const html of [fleet, cohorts, bigtable, ledger]) {
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
      expect(scripts.length).toBeGreaterThan(0);
      for (const s of scripts) {
        const body = s[1];
        if (body !== undefined) new Function(body);
      }
    }

    // fleet.html: RS = 1, binary search posOf matches linear search bit-for-bit, demand-driven rAF.
    expect(fleet).toContain("const RS = 1");
    expect(fleet).not.toContain("const base = [lerp(27");
    expect(fleet).toContain("const townsByPop =");
    expect(fleet).toContain("function requestDraw()");

    const posStart = fleet.indexOf("function posOf(p, t){");
    const posEnd = fleet.indexOf("\nfunction stateOf(", posStart);
    const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
    const posFast = new Function("clamp", "lerp", `${fleet.slice(posStart, posEnd)}; return posOf;`)(clamp, lerp) as (
      p: { k: string; t0: number; t1: number; len: number; cum: number[]; pts: [number, number][] },
      t: number,
    ) => [number, number, number];
    const posLinear = (
      p: { k: string; t0: number; t1: number; len: number; cum: number[]; pts: [number, number][] },
      t: number,
    ): [number, number, number] => {
      const f = clamp((t - p.t0) / (p.t1 - p.t0), 0, 1);
      const d = f * p.len;
      const c = p.cum;
      let i = 1;
      while (i < c.length - 1 && (c[i] ?? 0) < d) i++;
      const ci = c[i] ?? 0;
      const cPrev = c[i - 1] ?? 0;
      const g = (d - cPrev) / Math.max(1e-6, ci - cPrev);
      const a = p.pts[i - 1] ?? [0, 0];
      const b = p.pts[i] ?? [0, 0];
      return [lerp(a[0], b[0], g), lerp(a[1], b[1], g), Math.atan2(b[1] - a[1], b[0] - a[0])];
    };
    const pts: [number, number][] = Array.from({ length: 120 }, (_, i) => [i * 4.5, Math.sin(i * 0.2) * 30]);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1] ?? [0, 0];
      const cur = pts[i] ?? [0, 0];
      cum.push((cum[i - 1] ?? 0) + Math.hypot(cur[0] - prev[0], cur[1] - prev[1]));
    }
    const piece = { k: "d", t0: 10, t1: 110, len: cum[cum.length - 1] ?? 0, cum, pts };
    for (const t of [0, 10, 10.01, 25, 50, 73.5, 109.99, 110, 150]) {
      expect(posFast(piece, t)).toEqual(posLinear(piece, t));
    }

    // cohorts.html: cached wkLabels, RAMP_RGB, segCounts, early-return pointermove.
    expect(cohorts).toContain("const wkLabels =");
    expect(cohorts).toContain("const RAMP_RGB =");
    expect(cohorts).toContain("const segCounts = new Map()");
    expect(cohorts).toContain("if (c === hoverC && k === hoverK) return;");

    // bigtable.html: demand-driven rAF, measureText cache, precomputed colTotals, workerURL revocation.
    expect(bigtable).toContain("function scheduleFrame()");
    expect(bigtable).toContain("function measureCached(");
    expect(bigtable).toContain("SCAN.colTotals =");
    expect(bigtable).toContain("URL.revokeObjectURL(workerURL)");

    // ledger.html: Uint8Array MONTH_OF_DAY, memoized computeRecurring, rAF-debounced resize.
    expect(ledger).toContain("const MONTH_OF_DAY = new Uint8Array(DAYS)");
    expect(ledger).toContain("function computeRecurring()");
    expect(ledger).toContain("cancelAnimationFrame(rz)");
  });
});
