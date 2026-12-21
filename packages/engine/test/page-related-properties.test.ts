import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pagePreview } from "../src/page-evidence";
import { longPageText, pageMeasurement, pagePart } from "../src/page-parts";
import type { ToolContext } from "../src/tools/types";
import { createWebToolSource } from "../src/web-tools";

const url = "https://docs.example/manual";
const ask = pageMeasurement(`Read ${url}. Quote the value in seconds.`);
const measure = ask?.(url);
const entries = readFileSync(new URL("../../../SELF_HOSTING.md", import.meta.url), "utf8")
  .split("\n")
  .filter((l) => l.length < 120 && !/\d/.test(l) && l.length > 32);
const filler = entries.slice(0, 12);

test("688269f006 b3d5c4e7c4: find preserves literal lines and separates nearby values from a query that missed", () => {
  expect(filler.length).toBe(12);
  for (const name of ["Refresh", "Polling", "Interval"]) {
    for (const quote of ["'", '"', "’", "“"]) {
      const field = `The ${quote}${name}${quote} field must be at least`;
      const value = "a duration of 90 seconds.";
      const input = { url, budget: 20000, headings: [], requestedUnit: measure };
      for (const present of [false, true]) {
        const text = [
          ...(present ? [`${name} field used to configure the service`] : []),
          ...filler,
          field,
          value,
        ].join("\n");
        const query = present ? `${name} field` : "minimum duration";
        const o = { ...input, text, pick: { find: query } };
        const owner = {};
        const exact = pagePart({ ...o, requestedUnit: undefined }, owner);
        expect(exact.found).toBe(present);
        expect(exact.text).not.toContain(value);
        for (const cached of [undefined, owner]) {
          const got = pagePart(o, cached);
          expect(got.found).toEqual(present);
          expect(got.text).toContain("related measurements");
          const preview = pagePreview(got.text);
          expect(preview).toContain(`${field} ${value}`);
          expect(preview).not.toContain("related measurements");
          if (present) expect(preview).toContain(`${name} field used to configure the service`);
          else expect(preview).not.toContain(query);
          const numbers = got.text
            .split("\n")
            .slice(2)
            .flatMap(
              (l) =>
                l
                  .match(/^(\d+): /)
                  ?.slice(1)
                  .map(Number) ?? [],
            );
          expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b));
        }
      }
    }
  }
});

test("dc8290bcd0: unrelated units, ranges, sections and requests already showing a value are unchanged", () => {
  for (const value of ["90 seconds", "90\nseconds", "90 hours", "90 seconds/day"]) {
    for (const pick of [
      { find: "server address" },
      { find: "setting" },
      { find: "setting duration" },
      { lines: "4-6" },
      { section: "setup" },
    ]) {
      const text = [...filler, "The setting duration is set to", value, ...filler].join("\n");
      const o = { url, text, pick, headings: [], budget: 20000 };
      expect(pagePart({ ...o, requestedUnit: measure })).toEqual(pagePart(o));
    }
  }
});

test("7e77fd842e: the question scopes the hint even when a different agent read the page first", async () => {
  let count = 0;
  const source = createWebToolSource({
    resolveHost: async () => ["93.184.216.34"],
    fetch: async () => {
      count++;
      return new Response([...filler, "The field allows a maximum", "duration of 60 seconds.", ...filler].join("\n"));
    },
  });
  const ctx = { orgId: "workspace", agentId: "first", runId: "start" } as ToolContext;
  const tool = (await source.tools(ctx)).find((t) => t.name === "web_fetch");
  if (!tool) throw new Error("Missing reader");
  const pick = { url, find: "allowed duration" };
  for (const fresh of [false, true]) {
    const res = await tool.execute(pick, { ...ctx, agentId: "second", pageMeasurement: fresh ? ask : undefined });
    expect(res.content.includes("60 seconds")).toBe(fresh);
    expect(!!res.data?.kept).toBe(fresh);
  }
  expect((await tool.execute(pick, ctx)).content).not.toContain("60 seconds");
  expect(count).toBe(1);
});

test("a unit can wrap onto the next line, but the hint must never crowd out the literal context", () => {
  const title = "# Allowed duration";
  const opening = [title, ...filler, "Read this full introduction."].join("\n");
  const text = [opening, "# Examples", ...filler, "The default duration is 90", "seconds."].join("\n");
  const headings = [
    { line: 1, title: title.slice(2), level: 1 },
    { line: filler.length + 3, title: "Examples", level: 1 },
  ];
  const pick = { find: "allowed duration" };
  for (const budget of [800, 1200, 1500, 1800, 2000, 20000]) {
    const o = { url, text, headings, pick, budget };
    const ordinary = pagePart(o);
    const got = pagePart({ ...o, requestedUnit: measure });
    if (ordinary.text.includes("full introduction")) expect(got.text).toContain("full introduction");
    if (budget === 20000) expect(pagePreview(got.text)).toContain("90 seconds.");
  }
});

// dc8290bcd0, 8593454a01: preserve the entire evidence window within a paragraph,
// including qualifications. Don't start a second paragraph just to cut it off.
test("plain measurements omit a trailing paragraph fragment but keep nearby defaults and further hits", () => {
  const opening = filler.join("\n").repeat(12);
  for (const newline of ["\n", "\r\n"]) {
    for (const suffix of ["90 seconds.", "90\nseconds."]) {
      for (const gap of ["", "  ", "\t"]) {
        const statement = "The polling interval must be at least";
        const caveat = "when the server is overloaded.";
        const next = ["The storage layout for deployments", ...filler];
        const rows = [opening, statement, suffix, caveat, gap, ...next, "Default: 120 seconds."];
        const output = (parts: string[]) =>
          longPageText({ url, text: parts.join("\n").replaceAll("\n", newline), headings: [], budget: 2048, measure });
        const shown = output(rows);
        expect(pagePreview(shown)).toContain(`${statement} 90 seconds. ${caveat}`);
        expect(shown).not.toContain(next[0] ?? "");
        expect(shown).toContain("Default: 120 seconds.");
        for (const rule of ["Clients MUST NOT retry", "Default: disabled", "Não repetir se faltar sinal."]) {
          expect(output([opening, statement, suffix, gap, rule, ...next])).toContain(rule);
        }
        const adjacent = output([opening, statement, suffix, gap, "Default: 120 seconds.", ...next]);
        expect(pagePreview(adjacent)).toContain("90 seconds.");
        expect(adjacent).toContain("Default: 120 seconds.");
      }
    }
  }
});
