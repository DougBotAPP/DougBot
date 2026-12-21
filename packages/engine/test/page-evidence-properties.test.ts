import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ModelMessage } from "@dougbot/providers";
import { advance, callLine, decideTurnEnd, missingPageQuote, type TurnEnd } from "../src/continuation";
import { longPageText, pageHeadings, pagePart } from "../src/page-parts";

const url = new URL("../../../SELF_HOSTING.md", import.meta.url);
const guide = readFileSync(url, "utf8");
const lines = guide.split("\n");

test("find keeps every adjacent hit visible, including long lines first visited as context", () => {
  let checked = 0;
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1];
    if (!next || next.length <= 200) continue;
    for (const word of new Set(next.slice(200).match(/[a-z]{5,}/gi))) {
      const find = word.toLowerCase();
      if (!line.toLowerCase().includes(find)) continue;
      const text = [line, next].join("\n");
      const part = pagePart({ url: url.href, text, headings: [], pick: { find }, budget: 20000 });
      for (const n of [1, 2]) {
        const row = part.text.split("\n").find((s) => s.startsWith(`${n}: `));
        expect(row?.toLowerCase()).toContain(find);
      }
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test("every page preview fits its budget including the address, headings and reading instructions", () => {
  const headings = pageHeadings(guide);
  for (const budget of [512, 2048, 4096, 8000, 20000, guide.trim().length, guide.length + url.href.length + 10]) {
    const preview = longPageText({ url: url.href, text: guide, headings, budget });
    expect(preview.length).toBeLessThanOrEqual(budget);
    expect(preview).toContain(url.href);
  }
});

test("the judge sees verbatim evidence anywhere in a long successful read, never a draft presented as evidence", () => {
  let checked = 0;
  const input = { url: url.href };
  for (const [i, line] of lines.entries()) {
    const quote = line.match(/[a-zA-Z][a-zA-Z ,]{45,90}/)?.[0]?.trim();
    if (!quote || i < 10) continue;
    const content = lines.slice(i - 10, i + 10).join("\n");
    if (content.length < 500) continue;
    const result = { content };
    const reply = `> ${quote}`;
    const rendered = callLine("web_fetch", input, result, reply);
    expect(rendered).toContain(quote);
    expect(rendered.split(" → ")[1]?.length).toBeLessThanOrEqual(360);
    const failed = { content, isError: true };
    expect(callLine("web_fetch", input, failed, reply)).toBe(callLine("web_fetch", input, failed));
    const absent = lines.slice(0, 10).join("\n");
    if (!absent.includes(quote)) expect(callLine("web_fetch", input, { content: absent }, reply)).not.toContain(quote);
    checked++;
  }
  expect(checked).toBeGreaterThan(10);
});

test("literal quotations must occur in a successful read, never just in a draft or an argument", () => {
  const request = "Cite um trecho literal de cada documento.";
  const pages = (text: string, error = false): ModelMessage[] => [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "a", name: "web_fetch", input: { url: url.href, find: guide.slice(0, 200) } }],
    },
    { role: "user", content: [{ type: "tool_result", toolUseId: "a", content: text, isError: error }] },
  ];
  let count = 0;
  for (const [i, line] of lines.entries()) {
    const quote = line.match(/[a-zA-Z][a-zA-Z ,]{45,90}/)?.[0]?.trim();
    if (!quote || quote.length < 32) continue;
    const reply = `“${quote}”`;
    const altered = quote.replace(/\s+/, " something-absent ");
    if (quote === altered || guide.includes(altered)) continue;
    const sample = pages(`${i + 1}: ${line}`);
    expect(missingPageQuote(request, reply, sample)).toBe(false);
    expect(missingPageQuote(request, reply, pages(line, true))).toBe(true);
    for (const text of [`"${altered}"`, `> ${altered}`, `${reply} and “${altered}”`]) {
      expect(missingPageQuote(request, text, sample)).toBe(true);
      expect(missingPageQuote("Quote the exact wording.", text, sample)).toBe(true);
      expect(missingPageQuote("Explain this.", text, sample)).toBe(false);
      expect(missingPageQuote(request, text, [])).toBe(false);
    }
    count++;
  }
  expect(count).toBeGreaterThan(10);
});

test("a missing literal quote gets a bounded read instruction and never overrides a secret request or a hard stop", async () => {
  const turn: TurnEnd = {
    kind: "conversation",
    state: { count: 0 },
    executed: 2,
    bound: null,
    quiet: false,
    decided: null,
    unanswered: false,
    unreached: "",
    judged: "a quoted answer",
    mission: false,
    missingPageQuote: true,
    verdict: async () => "done",
    wakesLater: async () => false,
    comesBack: async () => false,
  };
  for (const verdict of [
    null,
    async () => "done" as const,
    async () => "unbacked" as const,
    async () => "untried" as const,
  ]) {
    const choice = await decideTurnEnd({ ...turn, verdict });
    expect(choice.rule).toBe("unbacked");
    expect(choice.nudge).toContain("web_fetch");
    const state = advance(turn.state, choice, turn.executed);
    expect((await decideTurnEnd({ ...turn, state })).outcome).toBe("done");
    expect((await decideTurnEnd({ ...turn, bound: "research_budget", verdict })).rule).toBe("research_budget");
  }
  expect((await decideTurnEnd({ ...turn, verdict: async () => "secret" })).rule).toBe("secret");
  expect((await decideTurnEnd({ ...turn, wakesLater: async () => true })).outcome).toBe("waiting");
});

test("numbered matches preserve a literal passage across lines and unrelated tools never trigger the check", () => {
  const request = "Give the exact quote.";
  const page = lines.filter((l) => l.length > 60 && !/["“”]/.test(l)).slice(0, 4);
  expect(page).toHaveLength(4);
  const text = page.join(" ");
  const reply = `"${text.slice(0, 280)}"`;
  const messages: ModelMessage[] = [
    { role: "assistant", content: [{ type: "tool_use", id: "r", name: "web_fetch", input: { url: url.href } }] },
    {
      role: "user",
      content: [
        { type: "tool_result", toolUseId: "r", content: page.map((line, i) => `${i + 1}: ${line}`).join("\n") },
      ],
    },
  ];
  expect(missingPageQuote(request, reply, messages)).toBe(false);
  const invalid = `“${text.slice(0, 70)} changed in the draft”`;
  expect(missingPageQuote(request, invalid, messages)).toBe(true);
  expect(missingPageQuote(`${request} ${invalid}`, invalid, messages)).toBe(false);
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "f", name: "read_file", input: {} }] });
  expect(missingPageQuote(request, invalid, messages)).toBe(false);
});
