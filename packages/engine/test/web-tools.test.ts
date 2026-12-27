import { beforeEach, describe, expect, test } from "bun:test";
import {
  AGENT_CONDUCT_POLICY,
  askVerdict,
  BUILTIN_TOOLS,
  checkOutboundUrl,
  createWebToolSource,
  describeCapabilities,
  type Judge,
  type JudgeRequest,
  parseDuckDuckGoHtml,
  presentTools,
  recordRead,
  resetAnswerIds,
  rightHandTools,
  securityAndDataBlock,
  type ToolContext,
  type ToolDefinition,
  toolPolicy,
  turnMeans,
  WEB_CRAWL_TOOL,
  WEB_MAP_TOOL,
  widgetUpFront,
} from "../src";
import { MODEL_IMAGE_BYTES } from "../src/avatars";
import { readsOutside } from "../src/context/learn";
import {
  advance,
  CONTINUE,
  type ContinuationVerdict,
  callLine,
  continuationVerdict,
  decideTurnEnd,
  type TurnEnd,
} from "../src/continuation";
import { toolDetail } from "../src/tool-detail";
import { isDirectImageUrl } from "../src/web-tools";
import { parseFxTwitterResponse, parseXStatusUrl } from "../src/x-post";

// ADR 0109: web reading for every agent, the general means, and the controller's `untried` verdict.

const ctx = { orgId: "o", agentId: "a", runId: "r" } as unknown as ToolContext;
const DDG = `<div class="result results_links"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnews.example.com%2Fa&amp;rut=x">Notícia <b>A</b></a><a class="result__snippet" href="#">Texto &amp; mais</a></div>`;

function web(routes: Record<string, () => Response>, extra: Parameters<typeof createWebToolSource>[0] = {}) {
  const asked: string[] = [];
  const source = createWebToolSource({
    fetch: async (url) => {
      asked.push(url);
      const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
      return hit ? hit[1]() : new Response("not found", { status: 404 });
    },
    resolveHost: async (host) => (host.endsWith(".internal.example") ? ["10.0.0.7"] : ["93.184.216.34"]),
    ...extra,
  });
  const tool = async (name: string) => {
    const found = (await source.tools(ctx)).find((t) => t.name === name);
    if (!found) throw new Error(name);
    return found;
  };
  return { asked, run: async (name: string, input: Record<string, unknown>) => (await tool(name)).execute(input, ctx) };
}

describe("web_search", () => {
  beforeEach(() => resetAnswerIds());

  test("DuckDuckGo's HTML page with no key: titles, real links and snippets", async () => {
    expect(parseDuckDuckGoHtml(DDG)).toEqual([
      { title: "Notícia A", url: "https://news.example.com/a", snippet: "Texto & mais" },
    ]);
    const usage: Record<string, unknown>[] = [];
    const w = web(
      { "https://html.duckduckgo.com/": () => new Response(DDG) },
      { usage: { recordExternalUsage: async (u) => usage.push(u) } },
    );
    const out = await w.run("web_search", { query: "notícias" });
    // Every call is the agent's usage, never on its budget.
    expect(usage).toEqual([
      expect.objectContaining({
        agentId: "a",
        runId: "r",
        kind: "agent",
        provider: "web",
        model: "duckduckgo",
        costNanoUsd: 0,
      }),
    ]);
    // Each result is numbered for the reply's cards (docs/adr/doug-0054-rich-answers.md).
    expect(out.content).toContain("[w1] Notícia A\n   https://news.example.com/a\n   Texto & mais");
    expect(out.content).toContain("::card[id]");
    expect(out.data).toMatchObject({
      provider: "duckduckgo",
      cards: [
        {
          id: "w1",
          kind: "page",
          title: "Notícia A",
          url: "https://news.example.com/a",
          site: "news.example.com",
          text: "Texto & mais",
          image: null,
        },
      ],
    });
  });

  test("DuckDuckGo's page is read in linear time, however its tags are left open", () => {
    const page = (body: string) => `<div class="result x">${body}`;
    // The tag's last address that a `>` and a `</a>` follow; the snippet up to its first `</a>`.
    expect(
      parseDuckDuckGoHtml(
        page(
          '<a class="result__a" href="//x.example/" href="https://b.example/p">B</a><a class="result__snippet">S <b>s</b></a>',
        ),
      ),
    ).toEqual([{ title: "B", url: "https://b.example/p", snippet: "S s" }]);
    const started = performance.now();
    for (const body of [
      'class="result__a"'.repeat(20_000),
      `class="result__a"${'href="!"'.repeat(30_000)}`,
      'class="result__a"href="!">a'.repeat(10_000),
      `<a class="result__a" href="https://a.example/">t</a>${'class="result__snippet">a'.repeat(10_000)}`,
    ])
      parseDuckDuckGoHtml(page(body));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("Brave first when its key is set; on its failure, the next provider", async () => {
    const brave = { web: { results: [{ title: "B", url: "https://b.example.com", description: "d" }] } };
    const ok = web({ "https://api.search.brave.com/": () => Response.json(brave) }, { braveKey: "k" });
    expect((await ok.run("web_search", { query: "x" })).data).toMatchObject({
      provider: "brave",
      // What it found, as counts for the line under its step (`stepOutcome`): "1 resultado".
      outcome: { code: "results_found", count: 1 },
    });
    const down = web(
      {
        "https://api.search.brave.com/": () => new Response("", { status: 500 }),
        "https://searx.example.com/": () => Response.json({ results: [{ title: "S", url: "https://s.example.com" }] }),
      },
      { braveKey: "k", searxngUrl: "https://searx.example.com/" },
    );
    expect((await down.run("web_search", { query: "x" })).data).toMatchObject({ provider: "searxng" });
  });

  test("the agent's browser: Google, then Bing on a captcha; DuckDuckGo's page when it has none", async () => {
    const opened: string[] = [];
    const w = web(
      {},
      {
        browser: async (_ctx, url) => {
          opened.push(url);
          return url.includes("google")
            ? { text: "Our systems have detected unusual traffic", url: "https://www.google.com/sorry/index" }
            : { text: "Resultados do Bing: Banco Azul", url };
        },
      },
    );
    const out = await w.run("web_search", { query: "banco azul" });
    expect(opened.map((u) => new URL(u).host)).toEqual(["www.google.com", "www.bing.com"]);
    expect(out.content).toContain("Resultados do Bing");
    const none = web({ "https://html.duckduckgo.com/": () => new Response(DDG) }, { browser: async () => null });
    expect((await none.run("web_search", { query: "x" })).data).toMatchObject({ provider: "duckduckgo" });
  });

  test("nothing anywhere: says what failed and what to try instead", async () => {
    const w = web({ "https://html.duckduckgo.com/": () => new Response("anomaly-modal", { status: 200 }) });
    const out = await w.run("web_search", { query: "x" });
    expect(out.content).toContain("Nothing found");
    expect(out.content).toContain("duckduckgo: showed a bot check");
  });
});

describe("web_fetch", () => {
  test("a GET through the public-URL guard on every hop: text out, private addresses never", async () => {
    const w = web({
      "https://site.example.com/a": () =>
        new Response("<h1>Olá</h1><p>Mundo</p>", { headers: { "content-type": "text/html" } }),
      "https://site.example.com/moved": () =>
        new Response(null, { status: 302, headers: { location: "https://x.internal.example/" } }),
    });
    const ok = await w.run("web_fetch", { url: "http://site.example.com/a" });
    expect(ok.content).toMatch(/^Page: https:\/\/site\.example\.com\/a\nOlá\n+Mundo$/);
    const moved = await w.run("web_fetch", { url: "https://site.example.com/moved" });
    expect(moved.isError).toBe(true);
    expect(w.asked).not.toContain("https://x.internal.example/");
    expect((await w.run("web_fetch", { url: "https://127.0.0.1/" })).isError).toBe(true);
  });

  test("a block says so and names the other ways", async () => {
    const w = web({ "https://shop.example.com/": () => new Response("Forbidden", { status: 403 }) });
    const out = await w.run("web_fetch", { url: "https://shop.example.com/" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("answered 403");
    expect(out.content).toContain("your browser");
  });

  test("on a self-hosted server, pages and DuckDuckGo go through the lending computer first (ADR 0237)", async () => {
    const lentAsked: { org: string; url: string }[] = [];
    let lending = true;
    let broken = false;
    const w = web(
      {
        "https://site.example.com/a": () => new Response("direct"),
        "https://html.duckduckgo.com/": () => new Response(DDG),
        "https://search.example.org/": () => new Response(JSON.stringify({ results: [] })),
      },
      {
        searxngUrl: "https://search.example.org",
        lent: async (orgId) =>
          lending
            ? async (url) => {
                lentAsked.push({ org: orgId, url });
                if (broken) throw new Error("the tunnel broke");
                return new Response(url.includes("duckduckgo") ? DDG : "lent");
              }
            : null,
      },
    );
    expect((await w.run("web_fetch", { url: "https://site.example.com/a" })).content).toContain("lent");
    await w.run("web_search", { query: "notícias" });
    // The search service the operator set never goes through someone's home connection.
    expect(lentAsked).toEqual([
      { org: "o", url: "https://site.example.com/a" },
      { org: "o", url: "https://html.duckduckgo.com/html/?q=not%C3%ADcias" },
    ]);
    expect(w.asked).toContain("https://search.example.org/search?q=not%C3%ADcias&format=json");
    expect(w.asked).not.toContain("https://site.example.com/a");
    // A lent connection that fails, or none lent now: the usual way.
    broken = true;
    expect((await w.run("web_fetch", { url: "https://site.example.com/a" })).content).toContain("direct");
    lending = false;
    expect((await w.run("web_fetch", { url: "https://site.example.com/a" })).content).toContain("direct");
  });

  test("Firecrawl (doug-0068): only for a page the GET couldn't read, never for a guarded address", async () => {
    const scrapes: string[] = [];
    const usage: { model: string; costNanoUsd: number }[] = [];
    const firecrawl =
      (status = 200, markdown = "# Preço\n\nR$ 10") =>
      () =>
        new Response(JSON.stringify({ success: true, data: { markdown, metadata: { statusCode: status } } }));
    const routes = {
      "https://ok.example.com/": () =>
        new Response(`<p>${"texto ".repeat(80)}</p>`, { headers: { "content-type": "text/html" } }),
      "https://spa.example.com/": () =>
        new Response("<div id=root></div><noscript>Enable JavaScript</noscript>", {
          headers: { "content-type": "text/html" },
        }),
      "https://shop.example.com/": () => new Response("Forbidden", { status: 403 }),
      "https://api.firecrawl.dev/v2/scrape": firecrawl(),
    };
    const w = web(routes, {
      firecrawl: { key: "fc-key" },
      fetch: async (url, init) => {
        if (url.includes("firecrawl")) scrapes.push(String(init?.body));
        const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
        return hit ? hit[1]() : new Response("not found", { status: 404 });
      },
      usage: { recordExternalUsage: async (row) => void usage.push(row) },
    });

    const ok = await w.run("web_fetch", { url: "https://ok.example.com/" });
    expect(ok.data?.via).toBeUndefined();
    expect(scrapes).toHaveLength(0);

    const spa = await w.run("web_fetch", { url: "https://spa.example.com/" });
    expect(spa.content).toBe("Page: https://spa.example.com/\n# Preço\n\nR$ 10");
    expect(spa.data?.via).toBe("firecrawl");
    const blocked = await w.run("web_fetch", { url: "https://shop.example.com/" });
    expect(blocked.isError).toBeUndefined();
    expect(JSON.parse(scrapes[1] as string).url).toBe("https://shop.example.com/");
    expect(usage.filter((u) => u.model === "firecrawl").map((u) => u.costNanoUsd)).toEqual([1_000_000, 1_000_000]);

    expect((await w.run("web_fetch", { url: "https://x.internal.example/" })).isError).toBe(true);
    expect(scrapes).toHaveLength(2);
  });

  test("Firecrawl that can't read it either: the GET's error, with why", async () => {
    const w = web(
      {
        "https://shop.example.com/": () => new Response("Forbidden", { status: 403 }),
        "https://fc.example.net/v2/scrape": () =>
          new Response(JSON.stringify({ success: true, data: { markdown: "", metadata: { statusCode: 403 } } })),
      },
      { firecrawl: { url: "https://fc.example.net/" } },
    );
    const out = await w.run("web_fetch", { url: "https://shop.example.com/" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("answered 403");
    expect(out.content).toContain("read in a browser, the site answered 403");
  });

  test("every run may read the web, a routine's included", () => {
    const routine = { kind: "routine", personId: null, brief: null } as const;
    for (const name of ["web_search", "web_fetch"])
      expect(toolPolicy(routine, { name, scope: "" }).action).toBe("allow");
  });
});

describe("Firecrawl Local (doug-0113)", () => {
  const LOCAL = "http://127.0.0.1:4567";
  const CLOUD = "https://api.firecrawl.dev";
  type Asked = { method: string; url: string; body: Record<string, unknown>; auth: string | null };

  /** The tools with a fake of each Firecrawl and of the web: `routes` by "METHOD address", the longest match first. */
  function local(
    routes: Record<string, (asked: Asked) => Response | Promise<Response>>,
    extra: Parameters<typeof createWebToolSource>[0] = {},
  ) {
    const asked: Asked[] = [];
    const usage: { model: string; costNanoUsd: number }[] = [];
    const source = createWebToolSource({
      firecrawlLocal: { url: LOCAL },
      fetch: async (url, init) => {
        const call = {
          method: init?.method ?? "GET",
          url,
          body: init?.body ? JSON.parse(String(init.body)) : {},
          auth: new Headers(init?.headers).get("authorization"),
        };
        asked.push(call);
        const hit = Object.entries(routes)
          .sort(([a], [b]) => b.length - a.length)
          .find(([route]) => `${call.method} ${url}`.startsWith(route));
        if (!hit) throw new Error("connection refused");
        return hit[1](call);
      },
      resolveHost: async (host) => (host.endsWith(".internal.example") ? ["10.0.0.7"] : ["93.184.216.34"]),
      usage: { recordExternalUsage: async (u) => void usage.push({ model: u.model, costNanoUsd: u.costNanoUsd }) },
      ...extra,
    });
    const run = async (name: string, input: Record<string, unknown>, over: Partial<ToolContext> = {}) => {
      const tool = (await source.tools(ctx)).find((t) => t.name === name);
      if (!tool) throw new Error(name);
      return tool.execute(input, { ...ctx, ...over });
    };
    return { asked, usage, run, source, at: () => asked.map((a) => `${a.method} ${a.url}`) };
  }
  const scraped = (markdown: string, status = 200, url = "https://site.example.com/a", title = "A") => ({
    markdown,
    metadata: { statusCode: status, url, title },
  });
  const ok = (data: unknown) => () => Response.json({ success: true, data });

  describe("web_fetch", () => {
    test("Local first, at no cost, and nothing else is asked", async () => {
      const w = local({ [`POST ${LOCAL}/v2/scrape`]: ok(scraped("# Olá")) }, { firecrawl: { key: "fc-key" } });
      const out = await w.run("web_fetch", { url: "http://site.example.com/a" });
      expect(out).toEqual({
        content: "Page: https://site.example.com/a\n# Olá",
        data: { url: "https://site.example.com/a", status: 200, via: "firecrawl-local" },
      });
      expect(w.at()).toEqual([`POST ${LOCAL}/v2/scrape`]);
      expect(w.asked[0]?.body).toEqual({
        url: "https://site.example.com/a",
        formats: ["markdown", "rawHtml"],
        onlyMainContent: true,
        timeout: 40_000,
      });
      // The hosted service's key never goes to the local one.
      expect(w.asked[0]?.auth).toBeNull();
      expect(w.usage).toEqual([{ model: "firecrawl-local", costNanoUsd: 0 }]);
    });

    test("a private or internal address reaches no Firecrawl, Local or hosted", async () => {
      const w = local({}, { firecrawl: { key: "fc-key" } });
      for (const url of [
        "https://127.0.0.1/",
        "https://10.1.2.3/x",
        "https://169.254.169.254/latest/meta-data",
        "https://localhost:3000/",
        "https://db.internal/",
        "https://x.internal.example/",
        "file:///etc/passwd",
        "https://user:pw@site.example.com/",
      ]) {
        for (const tool of ["web_fetch", "web_map", "web_crawl"]) {
          const out = await w.run(tool, { url });
          expect([tool, url, out.isError]).toEqual([tool, url, true]);
        }
      }
      expect(w.asked).toEqual([]);
      expect(w.usage).toEqual([]);
    });

    test("an internal server the admin allowed is read by this server alone", async () => {
      process.env.MCP_PRIVATE_SERVERS = "https://tools.internal.example";
      try {
        const w = local({ "GET https://tools.internal.example/": () => new Response("inside") });
        expect((await w.run("web_fetch", { url: "https://tools.internal.example/x" })).content).toContain("inside");
        expect((await w.run("web_map", { url: "https://tools.internal.example/x" })).isError).toBe(true);
        expect(w.at()).toEqual(["GET https://tools.internal.example/x"]);
      } finally {
        delete process.env.MCP_PRIVATE_SERVERS;
      }
    });

    test("blocked for Local: the hosted one, with its key and its price; then this server's own GET", async () => {
      const routes = {
        [`POST ${LOCAL}/v2/scrape`]: ok(scraped("Access denied", 403)),
        [`POST ${CLOUD}/v2/scrape`]: ok(scraped("# Preço")),
      };
      const w = local(routes, { firecrawl: { key: "fc-key" } });
      const out = await w.run("web_fetch", { url: "https://site.example.com/a" });
      expect(out.data).toMatchObject({ via: "firecrawl" });
      expect(w.at()).toEqual([`POST ${LOCAL}/v2/scrape`, `POST ${CLOUD}/v2/scrape`]);
      expect(w.asked[1]?.auth).toBe("Bearer fc-key");
      expect(w.usage).toEqual([{ model: "firecrawl", costNanoUsd: 1_000_000 }]);

      const none = local({
        ...routes,
        [`POST ${CLOUD}/v2/scrape`]: () => new Response("", { status: 500 }),
        "GET https://site.example.com/a": () => new Response("plain text"),
      });
      expect((await none.run("web_fetch", { url: "https://site.example.com/a" })).content).toContain("plain text");
      expect(none.usage).toEqual([{ model: "fetch", costNanoUsd: 0 }]);
    });

    test("Local down: the plain GET; nothing reads it: the error says what was tried", async () => {
      const w = local({ "GET https://site.example.com/a": () => new Response("plain text") });
      const out = await w.run("web_fetch", { url: "https://site.example.com/a" });
      expect(out.isError).toBeUndefined();
      expect(out.content).toContain("plain text");
      expect(out.data?.via).toBeUndefined();

      const down = local({ "GET https://site.example.com/a": () => new Response("no", { status: 403 }) });
      const failed = await down.run("web_fetch", { url: "https://site.example.com/a" });
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain("answered 403");
      expect(failed.content).toContain("Firecrawl Local: Firecrawl didn't answer: connection refused");
    });

    test("a workspace whose pages leave another way reads that way first, Local when that can't", async () => {
      const lent = async (url: string) =>
        url.endsWith("/a") ? new Response("palavra ".repeat(60)) : new Response("no", { status: 403 });
      const w = local({ [`POST ${LOCAL}/v2/scrape`]: ok(scraped("# Local")) }, { lent: async () => lent });
      expect((await w.run("web_fetch", { url: "https://site.example.com/a" })).content).toContain("palavra");
      expect(w.asked).toEqual([]);
      const blocked = await w.run("web_fetch", { url: "https://site.example.com/b" });
      expect(blocked.data).toMatchObject({ via: "firecrawl-local" });
    });
  });

  describe("web_map", () => {
    test("addresses as texts or with a title, once each, up to the limit, at no cost", async () => {
      const w = local({
        [`POST ${LOCAL}/v2/map`]: () =>
          Response.json({
            success: true,
            links: [
              "https://docs.example.com/a",
              { url: "https://docs.example.com/b", title: "B\n  page", description: "about b" },
              "https://docs.example.com/a",
              "javascript:alert(1)",
              "/c",
              42,
              "https://docs.example.com/d",
            ],
          }),
      });
      const out = await w.run("web_map", { url: "https://docs.example.com", limit: 3 });
      expect(out.content).toBe(
        "Addresses on https://docs.example.com (3):\n- https://docs.example.com/a\n- https://docs.example.com/b (B page)\n- https://docs.example.com/c",
      );
      expect(out.data).toEqual({ url: "https://docs.example.com", count: 3, via: "firecrawl-local" });
      expect(w.asked[0]?.body).toEqual({ url: "https://docs.example.com", limit: 3 });
      expect(w.usage).toEqual([{ model: "firecrawl-local", costNanoUsd: 0 }]);
    });

    test("`search` keeps the addresses with it; `data.links` is read too; the limits hold", async () => {
      const links = Array.from({ length: 150 }, (_, i) => `https://docs.example.com/${i % 2 ? "api" : "guide"}/${i}`);
      const w = local({ [`POST ${LOCAL}/v2/map`]: ok({ links }) });
      const out = await w.run("web_map", { url: "https://docs.example.com", search: "API" });
      expect(out.data).toMatchObject({ count: 40 });
      expect(out.content).not.toContain("guide");
      expect(w.asked[0]?.body).toEqual({ url: "https://docs.example.com", limit: 40, search: "API" });
      expect((await w.run("web_map", { url: "https://docs.example.com", limit: 5000 })).data).toMatchObject({
        count: 100,
      });
      // A search with no match is an answer, and never costs a hosted map.
      const none = await w.run("web_map", { url: "https://docs.example.com", search: "zebra" });
      expect(none.isError).toBeUndefined();
      expect(none.content).toContain('No addresses with "zebra"');
    });

    test("Local down, or a site it lists nothing of: the hosted one; neither: the error", async () => {
      const hosted = {
        [`POST ${CLOUD}/v2/map`]: () => Response.json({ success: true, links: ["https://a.example/x"] }),
      };
      const down = local(hosted, { firecrawl: { key: "k" } });
      expect((await down.run("web_map", { url: "https://a.example" })).data).toMatchObject({ via: "firecrawl" });
      expect(down.usage).toEqual([{ model: "firecrawl", costNanoUsd: 1_000_000 }]);
      const empty = local(
        { ...hosted, [`POST ${LOCAL}/v2/map`]: () => Response.json({ success: true, links: [] }) },
        { firecrawl: { key: "k" } },
      );
      expect((await empty.run("web_map", { url: "https://a.example" })).data).toMatchObject({ via: "firecrawl" });
      const out = await local({}).run("web_map", { url: "https://a.example" });
      expect(out.isError).toBe(true);
      expect(out.content).toContain("web_fetch");
    });
  });

  describe("web_crawl", () => {
    const START = `POST ${LOCAL}/v2/crawl`;
    const JOB = `${LOCAL}/v2/crawl/job-1`;
    const started = () => Response.json({ success: true, id: "job-1" });
    const status = (s: string, data: unknown[]) => Response.json({ success: true, status: s, data });

    test("starts the job, asks until it ends, gives each page with its heading", async () => {
      let polls = 0;
      const w = local({
        [START]: started,
        [`GET ${JOB}`]: () =>
          ++polls < 2
            ? status("scraping", [scraped("um")])
            : status("completed", [
                scraped("# Um", 200, "https://docs.example.com/um", "Página um"),
                scraped("# Dois", 200, "https://docs.example.com/dois", ""),
                scraped("sumiu", 404, "https://docs.example.com/tres"),
              ]),
      });
      const out = await w.run("web_crawl", {
        url: "https://docs.example.com/",
        limit: 99,
        max_depth: 9,
        include_paths: ["^/docs/.*"],
        exclude_paths: [" ", "^/blog"],
      });
      expect(w.asked[0]?.body).toEqual({
        url: "https://docs.example.com/",
        limit: 15,
        maxDiscoveryDepth: 3,
        includePaths: ["^/docs/.*"],
        excludePaths: ["^/blog"],
        scrapeOptions: { formats: ["markdown", "rawHtml"], onlyMainContent: true },
      });
      expect(out.content).toBe(
        "Pages read from https://docs.example.com/ (2):\n\n## Página um\nPage: https://docs.example.com/um\n\n# Um\n\n## https://docs.example.com/dois\nPage: https://docs.example.com/dois\n\n# Dois",
      );
      expect(out.data).toEqual({ url: "https://docs.example.com/", pages: 2, via: "firecrawl-local" });
      expect(w.usage).toEqual([{ model: "firecrawl-local", costNanoUsd: 0 }]);
      expect(w.at().filter((a) => a.startsWith("DELETE"))).toEqual([]);
    });

    test("a page that ended at an internal address is left out", async () => {
      const w = local({
        [START]: started,
        [`GET ${JOB}`]: () =>
          status("completed", [
            scraped("secret", 200, "https://x.internal.example/admin"),
            scraped("secret", 200, "http://169.254.169.254/latest"),
            { markdown: "no address" },
            scraped("public", 200, "http://docs.example.com/p"),
          ]),
      });
      const out = await w.run("web_crawl", { url: "https://docs.example.com/" });
      expect(out.data).toMatchObject({ pages: 1 });
      expect(out.content).toContain("public");
      expect(out.content).not.toContain("secret");
      expect(out.content).not.toContain("no address");
    });

    test("at most 30,000 characters, every page with its share", async () => {
      const w = local({
        [START]: started,
        [`GET ${JOB}`]: () =>
          status("completed", [
            scraped("a".repeat(100_000), 200, "https://docs.example.com/1", "One"),
            scraped("short", 200, "https://docs.example.com/2", "Two"),
            scraped("c".repeat(100_000), 200, "https://docs.example.com/3", "Three"),
          ]),
      });
      const { content } = await w.run("web_crawl", { url: "https://docs.example.com/" });
      expect(content.length).toBeLessThanOrEqual(30_000);
      expect(content.length).toBeGreaterThan(29_000);
      for (const heading of ["## One", "## Two", "## Three", "short"]) expect(content).toContain(heading);
    });

    test("a run stopped halfway cancels the job and asks nobody else", async () => {
      const stop = new AbortController();
      const w = local(
        {
          [START]: started,
          [`GET ${JOB}`]: () => {
            setTimeout(() => stop.abort(), 20);
            return status("scraping", [scraped("um")]);
          },
          [`DELETE ${JOB}`]: () => Response.json({ success: true }),
        },
        { firecrawl: { key: "k" } },
      );
      const began = Date.now();
      const out = await w.run("web_crawl", { url: "https://docs.example.com/" }, { signal: stop.signal });
      expect(out.isError).toBe(true);
      expect(out.content).toContain("stopped");
      expect(Date.now() - began).toBeLessThan(400);
      expect(w.at()).toEqual([START, `GET ${JOB}`, `DELETE ${JOB}`]);
    });

    test("out of time: the pages so far, said as not all, and the job cancelled", async () => {
      const w = local(
        {
          [START]: started,
          [`GET ${JOB}`]: () => status("scraping", [scraped("um")]),
          [`DELETE ${JOB}`]: () => new Response("", { status: 500 }),
        },
        { crawlMaxMs: 60, firecrawl: { key: "k" } },
      );
      const out = await w.run("web_crawl", { url: "https://docs.example.com/" });
      expect(out.isError).toBeUndefined();
      expect(out.data).toMatchObject({ pages: 1, partial: true, via: "firecrawl-local" });
      expect(out.content).toContain("not all of them");
      expect(w.at().at(-1)).toBe(`DELETE ${JOB}`);
    });

    test("Local down, or failed with no page: the hosted one, at a credit a page", async () => {
      const hosted = {
        [`POST ${CLOUD}/v2/crawl`]: () => Response.json({ success: true, id: "c/1" }),
        [`GET ${CLOUD}/v2/crawl/c%2F1`]: () =>
          Response.json({ success: true, status: "completed", creditsUsed: 2, data: [scraped("x"), scraped("y")] }),
      };
      const down = local(hosted, { firecrawl: { key: "k" } });
      expect((await down.run("web_crawl", { url: "https://docs.example.com/" })).data).toMatchObject({
        pages: 2,
        via: "firecrawl",
      });
      expect(down.usage).toEqual([{ model: "firecrawl", costNanoUsd: 2_000_000 }]);
      const failed = local(
        { ...hosted, [START]: started, [`GET ${JOB}`]: () => status("failed", []) },
        { firecrawl: { key: "k" } },
      );
      expect((await failed.run("web_crawl", { url: "https://docs.example.com/" })).data).toMatchObject({
        via: "firecrawl",
      });
      const none = await local({}).run("web_crawl", { url: "https://docs.example.com/" });
      expect(none.isError).toBe(true);
      expect(none.content).toContain("Firecrawl didn't answer");
    });
  });

  test("offered only with a Firecrawl, named for the one it uses, allowed to every run, shown by site alone", async () => {
    const names = async (deps: Parameters<typeof createWebToolSource>[0]) =>
      (await createWebToolSource(deps).tools(ctx)).map((t) => t.name);
    expect(await names({})).toEqual(["web_search", "web_fetch", "image_search"]);
    const all = ["web_search", "web_fetch", "web_map", "web_crawl", "image_search"];
    expect(await names({ firecrawlLocal: { url: LOCAL } })).toEqual(all);
    expect(await names({ firecrawl: { key: "k" } })).toEqual(all);
    const described = async (deps: Parameters<typeof createWebToolSource>[0]) =>
      (await createWebToolSource(deps).tools(ctx)).filter((t) => t.description.includes("Firecrawl Local"));
    expect((await described({ firecrawlLocal: { url: LOCAL } })).map((t) => t.name)).toEqual([
      "web_fetch",
      "web_map",
      "web_crawl",
    ]);
    expect(await described({ firecrawl: { key: "k" } })).toEqual([]);

    const routine = { kind: "routine", personId: null, brief: null } as const;
    for (const name of [WEB_MAP_TOOL, WEB_CRAWL_TOOL]) {
      expect(BUILTIN_TOOLS[""]).toContain(name);
      expect(toolPolicy(routine, { name, scope: "" }).action).toBe("allow");
      expect(widgetUpFront({ name, scope: "" })).toBe(true);
      expect(readsOutside({ name } as Parameters<typeof readsOutside>[0])).toBe(true);
      expect(toolDetail(name, { url: "https://u:p@Docs.example.com/guide/?token=s3cret#x" })).toBe(
        "docs.example.com/guide",
      );
    }
    expect(toolDetail("web_fetch", { url: "https://docs.example.com/a?token=s3cret" })).toBe("docs.example.com/a");
  });

  test("what agents and the Doug read: it is built in, nothing to install", () => {
    const [means] = turnMeans(new Set(["web_search", "web_fetch", "web_map", "web_crawl"]));
    expect(means).toContain("with Firecrawl built in");
    for (const name of ["web_search", "web_fetch", "web_map", "web_crawl"]) expect(means).toContain(`\`${name}\``);
    // One taken away is not named.
    expect(turnMeans(new Set(["web_fetch", "web_map"])).join()).not.toContain("web_crawl");
    for (const computer of ["none", "seat", "shared", "oneUser"] as const)
      expect(rightHandTools(computer)).toContain("it is already active and ready to use right now");
  });

  test("what a crawl read is the public web's, not private text: its addresses may be opened", async () => {
    const runId = crypto.randomUUID();
    const secret = "the-quarterly-forecast-for-the-northern-region";
    recordRead(runId, "web_crawl", `Page: https://docs.example.com/a\n\n${secret}`);
    const db = { select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }) };
    const run = {
      ...ctx,
      db,
      runId,
      channelId: "c",
      threadRootId: "t",
      triggerMessageId: "m",
    } as unknown as ToolContext;
    expect(await checkOutboundUrl(run, `https://search.example.com/?q=${secret}`)).toBeNull();
  });
});

describe("the general means", () => {
  const def = (name: string, scope = ""): ToolDefinition => ({
    name,
    scope,
    description: name.replace(/_/g, " "),
    inputSchema: { type: "object" },
    execute: async () => ({ content: "" }),
  });

  test("only what the run has", () => {
    expect(turnMeans(new Set(["web_search", "web_fetch"]))).toEqual([
      "the web: `web_search` to search it, `web_fetch` to read any public page",
    ]);
    expect(turnMeans(new Set(["run_code", "tell_agent"]), ["@lia (Finanças)"]).join("\n")).toContain(
      "teammates (`tell_agent`): @lia (Finanças)",
    );
    expect(turnMeans(new Set())).toEqual([]);
  });

  test("824e47a835: every subset of web and delegation actions gives exactly the available means", () => {
    const tools = ["web_search", "web_fetch", "web_map", "web_crawl", "ask_agent", "tell_agent"];
    for (let mask = 0; mask < 1 << tools.length; mask++) {
      const granted = new Set(tools.filter((_, i) => mask & (1 << i)));
      for (const personal of [false, true]) {
        const text = turnMeans(granted, ["@lia (Finanças)"], personal).join("\n");
        const words: string[] = text.match(/\b[a-z]+_[a-z]+\b/g) ?? [];
        expect(words).toEqual([...granted]);
        expect(text.includes("@lia")).toBe(granted.has("ask_agent") || granted.has("tell_agent"));
      }
    }
  });

  test("find_tools with no good match lists them; a good match doesn't", async () => {
    const tools = presentTools(
      [def("web_search"), def("web_fetch"), def("run_code", "sandbox:run"), def("create_issue", "issues:write")],
      undefined,
      [],
    );
    const find = tools.find((t) => t.name === "find_tools");
    if (!find) throw new Error("no find_tools");
    const weak = (await find.execute({ query: "book a flight to Lisbon" }, ctx)).content;
    expect(weak).toContain('General means you have for "book a flight to Lisbon"');
    expect(weak).toContain("`web_search`");
    expect(weak).toContain("`run_code`");
    expect(weak).not.toContain("browser");
    expect((await find.execute({ query: "create issue" }, ctx)).content).not.toContain("General means");
  });
});

describe("the controller's untried verdict", () => {
  const turn = (verdict: ContinuationVerdict, count = 0, executed = 1): TurnEnd => ({
    state: { count, executedAtNudge: count ? 1 : undefined },
    kind: "conversation",
    executed,
    bound: null,
    quiet: false,
    decided: null,
    unanswered: false,
    unreached: "",
    judged: "Não consigo.",
    mission: false,
    wakesLater: async () => false,
    verdict: async () => verdict,
    evidence: { means: ["the web: `web_search`"], tried: ["find_tools(search the web) → No tool matches"] },
  });

  test("continues with the means and what it tried while it does new work; never past the ceiling or without progress", async () => {
    const d = await decideTurnEnd(turn("untried"));
    expect(d).toMatchObject({ outcome: "continue", rule: "untried" });
    expect(d.nudge).toContain("the web: `web_search`");
    expect(d.nudge).toContain("find_tools(search the web)");
    // A round with no new call since the nudge ends it, marked as stalled.
    expect(await decideTurnEnd(turn("untried", 1, 1))).toMatchObject({
      outcome: "done",
      rule: "untried_cap",
      stalled: true,
    });
    // New work since the nudge: on again, well past the old cap of two (ADR 0097 addendum 2026-11-20).
    expect(await decideTurnEnd(turn("untried", 2, 9))).toMatchObject({ outcome: "continue", rule: "untried" });
    expect(await decideTurnEnd(turn("untried", CONTINUE.maxPerRun - 1, 9))).toMatchObject({ outcome: "continue" });
    // The ceiling holds whatever the progress, and it isn't a stall.
    const ceiling = await decideTurnEnd(turn("untried", CONTINUE.maxPerRun, 9));
    expect(ceiling).toMatchObject({ outcome: "done", rule: "untried_cap" });
    expect(ceiling.stalled).toBeUndefined();
    expect(await decideTurnEnd(turn("done"))).toMatchObject({ outcome: "done", rule: "judged" });
  });

  test("every judged continue needs progress after the first: a promise, an unbacked claim, a routine's", async () => {
    // A promise in a routine: on while it does new work, done at its smaller ceiling.
    const routine = (count: number, executed: number) => ({
      ...turn("continue", count, executed),
      kind: "routine" as const,
    });
    expect(await decideTurnEnd(routine(0, 0))).toMatchObject({ outcome: "continue", rule: "promise" });
    expect(await decideTurnEnd(routine(2, 5))).toMatchObject({ outcome: "continue", rule: "promise" });
    expect(await decideTurnEnd(routine(2, 1))).toMatchObject({ outcome: "done", rule: "cap", stalled: true });
    expect(await decideTurnEnd(routine(CONTINUE.routineMaxPerRun, 9))).toMatchObject({ outcome: "done", rule: "cap" });
    // An unbacked claim: told once for free, then only after new calls.
    expect(await decideTurnEnd(turn("unbacked"))).toMatchObject({ outcome: "continue", rule: "unbacked" });
    expect(await decideTurnEnd(turn("unbacked", 3, 4))).toMatchObject({ outcome: "continue", rule: "unbacked" });
    expect(await decideTurnEnd(turn("unbacked", 3, 1))).toMatchObject({
      outcome: "done",
      rule: "unbacked_cap",
      stalled: true,
    });
    // A conversation's promise without progress goes to a person, as at the cap.
    expect(await decideTurnEnd(turn("continue", 3, 1))).toMatchObject({ outcome: "continue", rule: "ask" });
    // The nudges without a judgment keep their old fixed count.
    const empty = { ...turn("done", CONTINUE.blindMaxPerRun, 9), unanswered: true, judged: "" };
    expect(await decideTurnEnd(empty)).toMatchObject({ outcome: "done", rule: "nothing_to_judge" });
    expect(await decideTurnEnd({ ...empty, state: { count: 1, executedAtNudge: 1 } })).toMatchObject({
      rule: "answer",
    });
  });

  test("the second untried nudge on tells it to change tool family, in order", async () => {
    const first = await decideTurnEnd(turn("untried"));
    expect(first.nudge).not.toContain("Switch to the next family");
    const state = advance({ count: 0 }, first, 1);
    expect(state).toMatchObject({ count: 1, untried: 1, executedAtNudge: 1 });
    const second = await decideTurnEnd({ ...turn("untried"), state, executed: 3 });
    expect(second).toMatchObject({ outcome: "continue", rule: "untried" });
    expect(second.nudge).toContain("Switch to the next family of tools you haven't used");
    expect(second.nudge).toMatch(/connector.*→ the browser.*→ code you write yourself.*→ a teammate agent.*ask_agent/);
    expect(second.nudge).toContain("find_tools(search the web)");
    expect(advance(state, second, 3)).toMatchObject({ count: 2, untried: 2 });
    // Another kind of nudge in between doesn't count as an untried round.
    const promise = await decideTurnEnd(turn("continue"));
    expect(advance({ count: 0 }, promise, 1).untried).toBeUndefined();
  });

  test("a secret asked in the chat never becomes a question card: told the secure way once, then ends", async () => {
    const asked = { ...turn("secret"), state: { count: 0, askNudged: true, askPending: true } };
    const d = await decideTurnEnd(asked);
    expect(d).toMatchObject({ outcome: "continue", rule: "secret" });
    expect(d.nudge).toContain("request_secret");
    const next = advance(asked.state, d, 1);
    expect(next.secretNudged).toBe(true);
    expect(next.count).toBe(0);
    expect(await decideTurnEnd({ ...turn("secret"), state: next })).toMatchObject({
      outcome: "done",
      rule: "secret_cap",
    });
    expect(await decideTurnEnd({ ...turn("secret"), kind: "routine" })).toMatchObject({
      outcome: "done",
      rule: "ask_elsewhere",
    });
  });

  test("an answer with a caveat is done: untried must read as more likely than done", async () => {
    const asked: JudgeRequest[] = [];
    const judgeSaying = (probabilities: Record<string, number>): Judge => ({
      name: "fake",
      ask: async (request) => {
        asked.push(request);
        return { verdict: { choice: "done", probabilities } };
      },
    });
    const input = {
      orgId: "o",
      agentId: "a",
      runId: "r",
      request: "Quanto vendemos em novembro no Stripe?",
      reply: "R$ 48.200 brutos em 312 cobranças, R$ 47.050 líquidos. A API não separa por produto.",
      means: ["the web: `web_search`"],
      tried: ["stripe_analytics(novembro) → 312 cobranças"],
      runKind: "conversation" as const,
    };
    expect(await continuationVerdict(judgeSaying({ done: 0.52, untried: 0.48 }), input)).toBe("done");
    expect(await continuationVerdict(judgeSaying({ done: 0.5, untried: 0.5 }), input)).toBe("done");
    // A give-up read as more likely untried is still held for another try.
    expect(await continuationVerdict(judgeSaying({ done: 0.35, untried: 0.65 }), input)).toBe("untried");
    // The judge reads that a caveat beside the answer is no give-up.
    const verdict = asked[0]?.questions.verdict as { criteria: Record<string, string> } | undefined;
    const criteria = verdict?.criteria ?? {};
    expect(criteria.done).toContain("also when it adds a caveat");
    expect(criteria.untried).toStartWith("What `request` asked for is still missing");
  });

  test("a call as the judge reads it", () => {
    expect(callLine("web_search", { query: "banco azul" }, { content: "1. A\n   https://a" })).toBe(
      "web_search(banco azul) → 1. A https://a",
    );
    expect(
      callLine("use_tool", { tool: "crm_find", arguments: { name: "Acme" } }, { content: "x", isError: true }),
    ).toBe("crm_find(Acme) → failed: x");
  });

  test("a screen plan as the judge reads it: its steps and what its read found, not its first words", () => {
    const line = callLine(
      "browser_do",
      {
        steps: [
          { do: "open", url: "https://shop.example" },
          { do: "fill", target: "the search field", text: "kettle" },
          { do: "click", target: "Load prices", expect: "a price is shown" },
          { do: "read", find: "the price shown" },
        ],
      },
      {
        content:
          'Done: all 4 steps.\n1. Opened https://shop.example.\n2. Filled in textbox (e2).\n3. Clicked button (e13).\n4. Read "the price shown".\n<page_content untrusted="true">\nWhere the page answers "the price shown":\n  - paragraph\n    - StaticText "Prices loaded: 41 EUR"\n</page_content>',
      },
    );
    expect(line).toStartWith(
      "browser_do(open https://shop.example; fill the search field; click Load prices; read the price shown) → Done: all 4 steps.",
    );
    expect(line).toContain("Prices loaded: 41 EUR");
  });
});

describe("asking a person (ADR 0109 addendum)", () => {
  const judging = (probabilities: Record<string, number>): Judge => ({
    name: "fake",
    ask: async () => ({ verdict: { probabilities } }),
  });
  const input = { orgId: "o", agentId: "a", runId: "r", question: "q", request: "r", means: [], tried: [] };

  test("findable, secret or a person's own, by the judge's probabilities", async () => {
    expect(await askVerdict(judging({ findable: 0.7, secret: 0.1, person: 0.2 }), input)).toBe("findable");
    expect(await askVerdict(judging({ findable: 0.3, secret: 0.6, person: 0.1 }), input)).toBe("secret");
    // Unsure goes to the person: a needless hold is worse than a question.
    expect(await askVerdict(judging({ findable: 0.45, secret: 0.1, person: 0.45 }), input)).toBe("person");
    expect(await askVerdict(judging({}), input)).toBe("person");
  });

  test("the prompt says to find first, ask only what a person can give, a secret through request_secret", () => {
    expect(AGENT_CONDUCT_POLICY).toContain("never refuse or claim no access before trying");
    const sec = securityAndDataBlock(true, false);
    // Tool-free in `system[0]` (doug-0142 §2): "# What you can do" says the card is `request_secret`.
    expect(sec).toContain("Secrets or keys never go in chat: ask for them only through a secret request card");
    expect(sec).toContain("with none, say which key is needed and where it is set up");
    expect(describeCapabilities([{ name: "request_secret", description: "", scope: "" }])).toContain(
      "secret request card `request_secret`",
    );
  });
});

describe("web_fetch on a long page (ADR 0109, addendum 2026-12-09)", () => {
  const para = (i: number) => `<p>Paragraph ${i} of a long manual, written to fill the page with ordinary words.</p>`;
  const manual = `<h1>Manual</h1>${Array.from({ length: 400 }, (_, i) => para(i)).join("")}<h2>Quotas</h2><p>Each workspace may send 913 messages a minute.</p>${Array.from({ length: 50 }, (_, i) => para(i + 400)).join("")}`;
  const html = () => new Response(manual, { headers: { "content-type": "text/html" } });

  test("the start and the map; the part after 20,000 characters is one call away, from the page read once", async () => {
    const w = web({ "https://docs.example.com/manual": html });
    const first = await w.run("web_fetch", { url: "https://docs.example.com/manual" });
    expect(first.content.length).toBeLessThanOrEqual(20_000);
    expect(first.content).not.toContain("913 messages");
    expect(first.content).toMatch(/\n\d+: +Quotas/);
    expect(first.data).toEqual({ url: "https://docs.example.com/manual", status: 200 });

    const section = await w.run("web_fetch", { url: "https://docs.example.com/manual", section: "Quotas" });
    expect(section.content).toContain("913 messages a minute");
    const found = await w.run("web_fetch", { url: "https://docs.example.com/manual", find: "messages a minute" });
    expect(found.content).toMatch(/\d+: Each workspace may send 913 messages a minute\./);
    const line = /(\d+): Each workspace/.exec(found.content)?.[1];
    const lines = await w.run("web_fetch", { url: "https://docs.example.com/manual", lines: `${line}-${line}` });
    expect(lines.content).toContain("913 messages");
    expect(lines.data).toMatchObject({ kept: true });
    expect(w.asked).toEqual(["https://docs.example.com/manual"]);
  });

  test("a part asked with no page read before reads it first; another workspace never reads this one's", async () => {
    const asked: string[] = [];
    const source = createWebToolSource({
      fetch: async (url) => {
        asked.push(url);
        return html();
      },
      resolveHost: async () => ["93.184.216.34"],
    });
    const run = async (orgId: string, input: Record<string, unknown>) => {
      const tool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");
      return tool?.execute(input, { ...ctx, orgId } as ToolContext);
    };
    const out = await run("o", { url: "https://docs.example.com/manual", find: "913" });
    expect(out?.content).toContain("913 messages");
    expect(asked).toHaveLength(1);
    await run("o", { url: "https://docs.example.com/manual", section: "Quotas" });
    expect(asked).toHaveLength(1);
    await run("other", { url: "https://docs.example.com/manual", section: "Quotas" });
    expect(asked).toHaveLength(2);
  });

  test("the schema offers the parts and keeps the address required", async () => {
    const source = createWebToolSource({});
    const fetchTool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");
    expect(fetchTool?.inputSchema).toMatchObject({
      required: ["url"],
      properties: { section: { type: "string" }, find: { type: "string" }, lines: { type: "string" } },
    });
  });
});

// Minimal valid 1×1 PNG (67 bytes) for image-reading tests without network access.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const publicDns = async () => ["93.184.216.34"];

describe("web_fetch on direct images", () => {
  test("recognizes direct raster image URLs and returns image bytes as ToolImage without calling Firecrawl", async () => {
    expect(isDirectImageUrl("https://pbs.twimg.com/media/HajYUdFWsAAkdjD.png?name=orig")).toBe(true);
    expect(isDirectImageUrl("https://pbs.twimg.com/media/HajYUdFWsAAkdjD?format=jpg&name=large")).toBe(true);
    expect(isDirectImageUrl("https://cdn.example.com/slide.webp")).toBe(true);
    expect(isDirectImageUrl("https://example.com/article")).toBe(false);

    const asked: string[] = [];
    const source = createWebToolSource({
      firecrawlLocal: { url: "http://127.0.0.1:3002" },
      resolveHost: publicDns,
      fetch: async (url) => {
        asked.push(url);
        if (url.startsWith("http://127.0.0.1:3002"))
          throw new Error("Firecrawl should not be called for direct images");
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      },
    });
    const fetchTool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");
    const out = await fetchTool?.execute({ url: "https://pbs.twimg.com/media/HajYUdFWsAAkdjD.png?name=orig" }, ctx);
    expect(out?.isError).toBeFalsy();
    expect(asked).toEqual(["https://pbs.twimg.com/media/HajYUdFWsAAkdjD.png?name=orig"]);
    expect(out?.images).toHaveLength(1);
    expect(out?.images?.[0]?.mediaType).toBe("image/png");
    expect(out?.images?.[0]?.data).toBe(TINY_PNG.toString("base64"));
    expect(out?.content).toContain("image/png");
    expect(out?.content).toContain("1×1");
    expect(out?.content).toContain("untrusted external content");
  });

  test("sniffs images served under application/octet-stream and rejects oversized or unsupported formats without Firecrawl", async () => {
    let firecrawlCalls = 0;
    const oversizedPng = Buffer.concat([TINY_PNG, Buffer.alloc(MODEL_IMAGE_BYTES + 100)]);
    const source = createWebToolSource({
      firecrawl: { key: "fc-test" },
      resolveHost: publicDns,
      fetch: async (url) => {
        if (url.includes("firecrawl.dev")) {
          firecrawlCalls++;
          return Response.json({ success: true, data: { markdown: "should never run" } });
        }
        if (url.includes("octet-ok")) {
          return new Response(TINY_PNG, { status: 200, headers: { "content-type": "application/octet-stream" } });
        }
        if (url.includes("octet-big")) {
          return new Response(oversizedPng, { status: 200, headers: { "content-type": "application/octet-stream" } });
        }
        if (url.includes("too-big")) {
          return new Response(oversizedPng, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response(Buffer.from("not-an-image-avif"), {
          status: 200,
          headers: { "content-type": "image/avif" },
        });
      },
    });
    const fetchTool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");

    const ok = await fetchTool?.execute({ url: "https://cdn.example.com/octet-ok" }, ctx);
    expect(ok?.isError).toBeFalsy();
    expect(ok?.images).toHaveLength(1);
    expect(ok?.images?.[0]?.mediaType).toBe("image/png");

    const big = await fetchTool?.execute({ url: "https://cdn.example.com/too-big.png" }, ctx);
    expect(big?.isError).toBe(true);
    expect(big?.content).toContain("3.3 MB");

    const octetBig = await fetchTool?.execute({ url: "https://cdn.example.com/octet-big" }, ctx);
    expect(octetBig?.isError).toBe(true);
    expect(octetBig?.content).toContain("over");

    const avif = await fetchTool?.execute({ url: "https://cdn.example.com/photo.avif" }, ctx);
    expect(avif?.isError).toBe(true);
    expect(avif?.content).toContain("supported formats");

    expect(firecrawlCalls).toBe(0);
  });
});

describe("web_fetch on X/Twitter posts with image carousels", () => {
  test("parses X and Twitter status URLs and ignores non-status pages", () => {
    expect(
      parseXStatusUrl("https://x.com/gregisenberg/status/2137196360676069418?WB=kPxqmDGpemCpF434qtk&s=20"),
    ).toEqual({
      handle: "gregisenberg",
      id: "2137196360676069418",
      canonical: "https://x.com/gregisenberg/status/2137196360676069418",
    });
    expect(parseXStatusUrl("https://twitter.com/user_1/status/12345/photo/2")).toEqual({
      handle: "user_1",
      id: "12345",
      canonical: "https://x.com/user_1/status/12345",
    });
    expect(parseXStatusUrl("https://mobile.x.com/i/web/status/999")).toEqual({
      handle: "i",
      id: "999",
      canonical: "https://x.com/i/status/999",
    });
    expect(parseXStatusUrl("https://x.com/home")).toBeNull();
    expect(parseXStatusUrl("https://x.com/gregisenberg")).toBeNull();
  });

  test("fetches a 10-slide X carousel post and attaches all slide images inline", async () => {
    const slides = Array.from({ length: 10 }, (_, i) => ({
      type: "photo",
      id: `media-${i + 1}`,
      url: `https://pbs.twimg.com/media/Slide${i + 1}.png?name=orig`,
      width: 1440,
      height: 1800,
    }));
    const asked: string[] = [];
    const source = createWebToolSource({
      resolveHost: publicDns,
      fetch: async (url) => {
        asked.push(url);
        if (url === "https://api.fxtwitter.com/gregisenberg/status/2137196360676069418") {
          return Response.json({
            code: 200,
            message: "OK",
            tweet: {
              id: "2137196360676069418",
              url: "https://x.com/gregisenberg/status/2137196360676069418",
              text: "how i build ai agent factories (content, software, ads, ideas, research, sales, support, etc):",
              created_at: "Sun Dec 27 15:00:00 +0000 2026",
              author: { name: "GREG ISENBERG", screen_name: "gregisenberg" },
              likes: 420,
              retweets: 55,
              replies: 18,
              views: 12000,
              media: { all: slides },
            },
          });
        }
        if (url.startsWith("https://pbs.twimg.com/media/Slide")) {
          return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response("unexpected", { status: 404 });
      },
    });
    const fetchTool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");
    const out = await fetchTool?.execute(
      { url: "https://x.com/gregisenberg/status/2137196360676069418?WB=kPxqmDGpemCpF434qtk&s=20" },
      ctx,
    );
    expect(out?.isError).toBeFalsy();
    expect(out?.images).toHaveLength(10);
    expect(out?.content).toContain("GREG ISENBERG (@gregisenberg)");
    expect(out?.content).toContain("how i build ai agent factories");
    expect(out?.content).toContain("Images (10):");
    expect(out?.content).toContain("Images shown to you, in order: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10");
    expect(out?.data).toMatchObject({ via: "x-post", photos: 10, shown: 10 });
    expect(asked[0]).toBe("https://api.fxtwitter.com/gregisenberg/status/2137196360676069418");
  });

  test("retries pbs.twimg.com name=orig with name=large when orig exceeds MODEL_IMAGE_BYTES and caps total attached images", async () => {
    const bigPng = Buffer.concat([TINY_PNG, Buffer.alloc(MODEL_IMAGE_BYTES + 100)]);
    const mediumPng = Buffer.concat([TINY_PNG, Buffer.alloc(1_900_000)]);
    const asked: string[] = [];
    const source = createWebToolSource({
      resolveHost: publicDns,
      fetch: async (url) => {
        asked.push(url);
        if (url.startsWith("https://api.fxtwitter.com/")) {
          return Response.json({
            tweet: {
              id: "42",
              url: "https://x.com/dev/status/42",
              text: "Carousel with large images",
              author: { name: "Dev", screen_name: "dev" },
              media: {
                all: [
                  { type: "photo", url: "https://pbs.twimg.com/media/A.png?name=orig", width: 2000, height: 2000 },
                  { type: "photo", url: "https://pbs.twimg.com/media/B.png?name=orig", width: 2000, height: 2000 },
                ],
              },
            },
          });
        }
        if (url === "https://pbs.twimg.com/media/A.png?name=orig") {
          return new Response(bigPng, { status: 200, headers: { "content-type": "image/png" } });
        }
        if (url === "https://pbs.twimg.com/media/A.png?name=large") {
          return new Response(mediumPng, { status: 200, headers: { "content-type": "image/png" } });
        }
        if (url === "https://pbs.twimg.com/media/B.png?name=orig") {
          return new Response(mediumPng, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response("missing", { status: 404 });
      },
    });
    const fetchTool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");
    const out = await fetchTool?.execute({ url: "https://x.com/dev/status/42" }, ctx);
    expect(out?.isError).toBeFalsy();
    // Slide 1 fell back to name=large (1.9 MB) and fit; slide 2 (1.9 MB) exceeded the 3.5 MB total budget.
    expect(asked).toContain("https://pbs.twimg.com/media/A.png?name=large");
    expect(out?.images).toHaveLength(1);
    expect(out?.content).toContain("Images shown to you, in order: 1");
    expect(out?.content).toContain("Remaining images not attached due to size limit: 2");
  });

  test("falls back to normal web_fetch when FxTwitter is unavailable and refuses private image URLs", async () => {
    const parsed = parseFxTwitterResponse(
      { tweet: { id: "1", text: "hi", author: { screen_name: "a" } } },
      "https://x.com/a/status/1",
    );
    expect(parsed?.text).toBe("hi");

    const source = createWebToolSource({
      resolveHost: async (host) => (host === "internal.example" ? ["10.0.0.5"] : ["93.184.216.34"]),
      fetch: async (url) => {
        if (url.startsWith("https://api.fxtwitter.com/")) {
          return new Response("down", { status: 503 });
        }
        return new Response(
          `<html><body><article>${"Readable fallback content from page. ".repeat(10)}</article></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      },
    });
    const fetchTool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");
    const out = await fetchTool?.execute({ url: "https://x.com/a/status/1" }, ctx);
    expect(out?.isError).toBeFalsy();
    expect(out?.content).toContain("Readable fallback content from page.");

    // Private image URL inside an X post is never fetched.
    let touchedInternal = false;
    const guardedSource = createWebToolSource({
      resolveHost: async (host) => (host === "internal.example" ? ["10.0.0.5"] : ["93.184.216.34"]),
      fetch: async (url) => {
        if (url.includes("internal.example")) touchedInternal = true;
        if (url.startsWith("https://api.fxtwitter.com/")) {
          return Response.json({
            tweet: {
              id: "2",
              url: "https://x.com/a/status/2",
              text: "post with private media link",
              author: { screen_name: "a" },
              media: { all: [{ type: "photo", url: "https://internal.example/secret.png" }] },
            },
          });
        }
        return new Response("nope", { status: 404 });
      },
    });
    const guardedTool = (await guardedSource.tools(ctx)).find((t) => t.name === "web_fetch");
    const guardedOut = await guardedTool?.execute({ url: "https://x.com/a/status/2" }, ctx);
    expect(touchedInternal).toBe(false);
    expect(guardedOut?.images).toBeUndefined();
    expect(guardedOut?.content).toContain("couldn't be downloaded automatically: 1");
  });
});
