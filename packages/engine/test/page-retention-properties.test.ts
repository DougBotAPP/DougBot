import { expect, test } from "bun:test";
import { pageHeadings, pagePart } from "../src/page-parts";
import type { ToolContext } from "../src/tools/types";
import { createWebToolSource, ReadPages, WEB_FETCH_TOOL } from "../src/web-tools";

const original = "https://docs.example/start";
const final = "https://docs.example/manual";
const addresses = [original, final];
const limit = 600_000; // ADR 0109, addendum 2026-12-09

const cache = (maxChars?: number) => new ReadPages(undefined, maxChars, () => 0);
const page = (body: string, url = final) => ({ url, status: 200, body, headings: pageHeadings(body), media: "" });

function readSection(pages: ReadPages, org: string, url: string, section: string) {
  const read = pages.get(org, url);
  if (!read) throw new Error(`Missing page for ${org} at ${url}`);
  return pagePart({ url: read.url, text: read.body, headings: read.headings, pick: { section }, budget: 20_000 }, read);
}

test("7e77fd842e replacements and duplicate keys leave exactly the most recent bodies that fit", () => {
  const bodies = ["a", "éé", "🧭x", "漢字漢字", "abcdefghi"];
  const incoming = "https://docs.example/next";
  for (const warm of bodies) {
    for (const cold of bodies) {
      const budget = warm.length + cold.length;
      for (const next of bodies) {
        const pages = cache(budget);
        pages.set("org", [final], page("x".repeat(budget)));
        pages.set("org", [final, final], page(warm));
        pages.set("org", [original], page(cold, original));
        // Reading the first entry makes the second the oldest. The cache is exactly full.
        expect(pages.get("org", original)?.body).toBe(cold);
        expect(pages.get("org", final)?.body).toBe(warm);
        pages.set("org", [incoming], page(next, incoming));
        expect(pages.get("org", incoming)?.body).toBe(next.length <= budget ? next : undefined);
        if (next.length > budget) continue;
        expect(pages.get("org", original)).toBeNull();
        expect(pages.get("org", final)?.body).toBe(next.length <= cold.length ? warm : undefined);
      }
    }
  }
});

test("7e77fd842e the default 12 million character budget spans workspaces", () => {
  const pages = cache();
  const full = page("a".repeat(limit));
  const orgs = Array.from({ length: 20 }, (_, i) => `org-${i}`);
  for (const org of orgs) pages.set(org, [final], full);
  for (const org of orgs) expect(pages.get(org, final)?.body.length).toBe(limit);
  pages.set("another", [final], page("b"));
  for (const [i, org] of orgs.entries()) expect(pages.get(org, final)?.body.length).toBe(i ? limit : undefined);
  expect(pages.get("another", final)?.body).toBe("b");
});

test("7e77fd842e both addresses expire 15 minutes after each workspace's last write, even on repeated hits", () => {
  const ttl = 15 * 60_000;
  let now = 0;
  const pages = new ReadPages(undefined, undefined, () => now);
  pages.set("a", addresses, page("first"));
  pages.set("b", addresses, page("other"));
  now = ttl / 2;
  pages.set("a", addresses, page("updated"));
  for (const time of [ttl - 1, ttl + 1, ttl * 1.5 - 1, ttl * 1.5 + 1]) {
    now = time;
    for (const url of addresses) {
      expect(pages.get("a", url)?.body).toBe(now < ttl * 1.5 ? "updated" : undefined);
      expect(pages.get("b", url)?.body).toBe(now < ttl ? "other" : undefined);
      expect(pages.get("c", url)).toBeNull();
    }
  }
});

test("7e77fd842e an expired hit frees its entire share before the next write", () => {
  for (const body of ["a", "🌿", "漢字漢字", "abcdefghi"]) {
    let now = 0;
    const pages = new ReadPages(100, body.length + 1, () => now);
    pages.set("old", [final], page(body));
    now = 90;
    pages.set("live", [final], page("b"));
    expect(pages.get("old", final)?.body).toBe(body);
    now = 101;
    expect(pages.get("old", final)).toBeNull();
    pages.set("new", [final], page(body));
    expect(pages.get("live", final)?.body).toBe("b");
    expect(pages.get("new", final)?.body).toBe(body);
  }
});

test("f2f4f598dd each address keeps the longest intact UTF-16 prefix up to 600,000 units", () => {
  for (const suffix of ["", "é", "🧭", "x🧭", "🧭🧭y"]) {
    for (const gap of [0, 1, 2, 3]) {
      const prefix = "a".repeat(limit - gap);
      const full = page(prefix + suffix);
      let expected = prefix;
      for (const char of suffix) {
        if (expected.length + char.length > limit) break;
        expected += char;
      }
      const pages = cache(2 * expected.length);
      pages.set("org", addresses, full);
      for (const url of addresses) {
        const kept = pages.get("org", url);
        expect(kept?.body.length).toBe(expected.length);
        expect(kept?.body.startsWith(prefix)).toBe(true);
        expect(kept?.body.slice(prefix.length)).toBe(expected.slice(prefix.length));
      }
      expect(full.body.length).toBe(prefix.length + suffix.length);
    }
  }
});

test("7e77fd842e retained sections cannot point past the text or name the missing half of a heading", () => {
  const heading = "## Release notes";
  for (const newline of ["\n", "\r\n"]) {
    for (const available of [0, 3, heading.length - 1, heading.length, heading.length + 1]) {
      const prefix = `# Manual${newline}`.padEnd(limit - available - newline.length, "x");
      const full = page([prefix, heading, "## Appendix", "Extra details"].join(newline));
      const pages = cache();
      pages.set("org", addresses, full);
      for (const url of addresses) {
        for (const section of ["Manual", "Release notes", "Appendix"]) {
          const part = readSection(pages, "org", url, section);
          const present = section === "Manual" || (section === "Release notes" && available >= heading.length);
          expect(part.found, JSON.stringify({ newline, available, section })).toBe(present);
        }
      }
      expect(full.headings).toHaveLength(3);
    }
  }
});

test("7e77fd842e empty bodies cannot accumulate unlimited addresses outside the character budget", () => {
  for (const budget of [1, 4, 16]) {
    const pages = cache(budget);
    const urls = Array.from({ length: 64 }, (_, i) => `${final}/${i}`);
    for (const url of urls) pages.set("org", [url], page("", url));
    // A cached entry needs at least one unit of space, even if its body is empty.
    expect(urls.filter((url) => pages.get("org", url)).length).toBeLessThanOrEqual(budget);
    pages.set("org", addresses, page("a"));
    pages.set("org", addresses, page(""));
    for (const url of addresses) expect(pages.get("org", url)?.body ?? "").toBe("");
    const replacement = "r".repeat(budget);
    pages.set("org", [final], page(replacement));
    expect(pages.get("org", final)?.body).toBe(replacement);
  }
});

test("7e77fd842e tiny responses also respect the address limit across original and redirected URLs", () => {
  const pages = cache();
  for (let i = 0; i < 2048; i++) {
    const url = `${final}/${i}`;
    pages.set("org", [`${original}/${i}`, url], page("a", url));
  }
  // 4,096 addresses fit. Touch the first key and make room for a new one.
  expect(pages.get("org", `${original}/0`)?.body).toBe("a");
  pages.set("org", [final], page("b"));
  expect(pages.get("org", `${final}/0`)).toBeNull();
  expect(pages.get("org", `${original}/0`)?.body).toBe("a");
  expect(pages.get("org", final)?.body).toBe("b");
});

test("2b6736d6e3 930e9be913 b1c387f17b both redirect keys find the refreshed ASCII or Unicode lines across wraps", async () => {
  let body = "";
  const calls: string[] = [];
  const source = createWebToolSource({
    readPages: cache(),
    resolveHost: async () => ["93.184.216.34"],
    fetch: async (url) => {
      calls.push(url);
      return url === original ? Response.redirect(final) : new Response(body);
    },
  });
  const ctx = { orgId: "org", agentId: "agent", runId: "run" } as ToolContext;
  const tool = (await source.tools(ctx)).find((t) => t.name === WEB_FETCH_TOOL);
  if (!tool) throw new Error(WEB_FETCH_TOOL);
  for (const [revision, label] of ["manual", "🧭 東京", "ação", "🚀"].entries()) {
    const opening = [
      `# ${label}`,
      ...Array<string>(revision + 1).fill("An introduction to local transfer limits. ".repeat(5)),
    ];
    const parts = ["The maximum", "payload for", "each upload", `is ${1024 + revision} bytes.`];
    const width = 2 + (revision % 3);
    const rows = [...parts.slice(0, width - 1), parts.slice(width - 1).join(" ")];
    body = [...opening, ...rows].join("\n");
    const fresh = await tool.execute({ url: original }, ctx);
    expect(fresh.content).toContain(body);
    for (const url of addresses) {
      const found = await tool.execute({ url, find: parts.join(" ") }, ctx);
      expect(found.data).toMatchObject({ kept: true, url: final, status: 200 });
      for (const [i, row] of rows.entries()) expect(found.content).toContain(`\n${opening.length + i + 1}: ${row}`);
      const last = opening.length + width;
      const line = await tool.execute({ url, lines: `${last}-${last}` }, ctx);
      expect(line.content).toEndWith(`is ${1024 + revision} bytes.`);
      expect(line.content).not.toContain("The maximum");
    }
    expect(calls.splice(0)).toEqual([original, final]);
  }
  // A successful empty refresh must not resurrect the previous revision through either address.
  body = "";
  const empty = await tool.execute({ url: original }, ctx);
  expect(empty.isError).not.toBe(true);
  for (const url of addresses) {
    const lines = await tool.execute({ url, lines: "1-20" }, ctx);
    expect(lines.content).not.toContain("bytes.");
  }
});

test("e49711c28a 6be39435e4 a cached numbered section keeps its wrapped title and ambiguity local to the workspace", () => {
  const pages = cache();
  const title = "Long-term storage";
  const first = "1. Long-\n   term storage";
  const text = (next: string) => `${first}\n\n${"Original rule. ".repeat(60)}\n\n2. ${next}\n\nAnother rule.`;
  for (const [org, next] of [
    ["one", "Exceptions"],
    ["two", title],
  ] as const) {
    pages.set(org, addresses, page(text(next)));
  }
  for (const url of addresses) {
    for (const org of ["one", "two"]) {
      const numbered = readSection(pages, org, url, "1");
      expect(numbered.found).toBe(true);
      expect(numbered.text).toContain(first);
      expect(numbered.text).not.toContain("Another rule.");
      const named = readSection(pages, org, url, title);
      if (org === "one") expect(named).toEqual(numbered);
      else {
        expect(named.found).toBe(false);
        expect(named.text).toContain(`2. ${title}`);
      }
    }
  }
});
