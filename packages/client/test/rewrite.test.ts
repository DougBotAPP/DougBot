import { expect, test } from "bun:test";
import { array, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import type { Message } from "../src/api/types";
import { changedSpan, editing, rewriteFrame, rewriteRows } from "../src/lib/rewrite";

function row(id: string, body: string, person = false) {
  const message: Message = {
    id,
    body,
    channelId: "chat",
    threadId: null,
    createdAt: "2026-10-01",
    author: person ? { type: "person", id: "me" } : { type: "agent", id: "ada" },
    agentRunId: person ? null : id,
    mentionedAgentIds: [],
  };
  return { kind: "message", key: id, message };
}
const first = row("first", "Hoje o café sai por R$ 10 ☕");
const ask = row("ask", "Troque 10 por 12", true);
const next = row("next", "Hoje o café sai por R$ 12 ☕");

test("ten corrections stay at the original position, with previous copies and latest action id", () => {
  const rows = [first];
  for (let i = 1; i <= 10; i++)
    rows.push(row(`ask${i}`, "Pode mudar o valor?", true), row(`v${i}`, `Hoje o café sai por R$ ${10 + i} ☕`));
  const shown = rewriteRows(rows, null, "v10");
  expect(shown.length).toBe(11);
  expect(shown[0]?.message.id).toBe("v10");
  expect(shown[0]?.message.rewrite?.versions.map((v) => v.body)).toEqual(
    rows
      .filter((_, i) => i % 2 === 0)
      .slice(0, -1)
      .map((r) => r.message.body),
  );
  expect(shown[0]?.message.rewrite?.animate).toBe(true);
  expect(rewriteRows(rows)[0]?.message.rewrite?.animate).toBe(false);
  expect(rows[0]?.message.rewrite).toBeUndefined();
  expect(rows[0]?.message.body).toBe(first.message.body);
});

test("draft suppression is limited to this agent and request", () => {
  const messages = [first.message, ask.message];
  expect(editing(messages, "ada", "ask")).toBe(true);
  expect(editing(messages, "other", "ask")).toBe(false);
  expect(editing(messages, "ada", "other")).toBe(false);
});

test("keep both rows for separate answers, other agents, links to originals and cards", () => {
  for (const patch of [
    { meta: { approvalId: "a" } },
    { pinned: true },
    { body: `${next.message.body} ::card_2[details]` },
    { body: `${next.message.body}\n\`\`\`ts` },
    { meta: { files: ["id"] } },
    { threadId: "other" },
    { author: { type: "agent" as const, id: "other" } },
    { body: "Claro! Vamos conversar sobre outra coisa." },
  ]) {
    const rows = [first, ask, { ...next, message: { ...next.message, ...patch } }];
    expect(rewriteRows(rows)).toBe(rows);
  }
  const rows = [first, ask, next];
  expect(rewriteRows(rows, "first")).toBe(rows);
  expect(rewriteRows([first, row("other", "Faz outra versão", true), next])).toHaveLength(3);
  expect(rewriteRows([first, ask, ask, next])).toHaveLength(4);
  expect(rewriteRows([first, ask, next])).toHaveLength(2);
});

test("erase and retype only the changed graphemes, including a family emoji", () => {
  const span = changedSpan("Oi 👨‍👩‍👧‍👦 aqui", "Oi ☕ aqui");
  expect(rewriteFrame(span, 0)).toEqual({ left: "Oi ", marked: "👨‍👩‍👧‍👦", right: " aqui" });
  expect(rewriteFrame(span, 0.5).marked).toBe("");
  expect(rewriteFrame(span, 1).marked).toBe("☕");
});

test("each folded version keeps the request that changed it, without the agent's handle", () => {
  const asked = row("asked", "@ada Troque 10 por 12", true);
  const shown = rewriteRows([first, asked, next]);
  expect(shown[0]?.message.rewrite?.versions).toEqual([
    { id: "first", body: first.message.body, ask: "Troque 10 por 12" },
  ]);
});

test("asking one detail back, in either language, folds the agent's next version into the same reply", async () => {
  const { en } = await import("@dougbot/i18n/en");
  const { ptBR } = await import("@dougbot/i18n/pt-BR");
  for (const words of [en, ptBR]) {
    const restore = (words.copyCraft as unknown as { restore: Record<string, string> }).restore;
    for (const kind of ["swap", "remove", "putBack"]) {
      const said = String(restore[kind]).replace("{{now}}", "12").replace("{{before}}", "10");
      const shown = rewriteRows([first, row(`ask-${kind}`, `@ada ${said}`, true), next]);
      expect(shown[0]?.message.id).toBe("next");
      expect(shown[0]?.message.rewrite?.versions[0]?.ask).toBe(said);
    }
  }
});

test("only a reply immediately after a person can fold, so agent-only histories never need text comparisons", () => {
  let reads = 0;
  const rows = Array.from({ length: 500 }, (_, i) => {
    const original = row(String(i), "");
    return {
      ...original,
      message: {
        ...original.message,
        get body() {
          reads++;
          return "a long reply";
        },
      },
    };
  });
  expect(rewriteRows(rows)).toBe(rows);
  expect(reads).toBe(0);
});

test("folding and animation agree with grapheme boundaries even where a common prefix or suffix splits a cluster", () => {
  const parts = array(
    pick(["a", "é", "e", "\u0301", "\r", "\n", "👨‍👩‍👧‍👦", "👨", "🇧🇷", "🇧", "🇷", "🏽", "❤", "❤️", "क", "्", "न", "‍"]),
    { max: 8 },
  );
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const split = (s: string) => Array.from(segmenter.segment(s), (g) => g.segment);
  forAll(
    record({ prefix: parts, a: parts, b: parts, suffix: parts }),
    ({ prefix, a, b, suffix }) => {
      const value = (middle: string[]) => ["L", ...prefix, ...middle, ...suffix, "R"].join("");
      const first = value(a),
        last = value(b);
      const x = split(first),
        y = split(last);
      const left = [],
        right = [];
      while (x.length && x[0] === y[0]) {
        left.push(x.shift());
        y.shift();
      }
      while (x.length && x.at(-1) === y.at(-1)) {
        right.unshift(x.pop());
        y.pop();
      }
      const span = { left: left.join(""), right: right.join(""), removed: x, added: y };
      expect(changedSpan(first, last)).toEqual(span);
      const kept = span.left.length + span.right.length;
      const should = first !== last && kept >= Math.max(4, Math.max(first.length, last.length) * 0.45);
      const rows = [row("a", first), ask, row("b", last)];
      expect(rewriteRows(rows).length).toBe(should ? 2 : 3);
    },
    { runs: 800 },
  );
});

test("history is private to each projected chain and never accumulates across redraws", () => {
  forAll(
    int(1, 70),
    (length) => {
      const source = [row("original", "Sale at the cafe, offer number 0")];
      for (let i = 1; i <= length; i++)
        source.push(row(`ask${i}`, "Change the number", true), row(`v${i}`, `Sale at the cafe, offer number ${i}`));
      const once = rewriteRows(source);
      const expected = source
        .filter((_, i) => !(i % 2))
        .slice(0, -1)
        .map((r) => r.message.id);
      const versions = once[0]?.message.rewrite?.versions;
      expect(versions?.map((v) => v.id)).toEqual(expected);
      const again = rewriteRows(source);
      expect(again).toEqual(once);
      expect(again[0]?.message.rewrite?.versions).not.toBe(versions);
      expect(source.every((r) => !r.message.rewrite)).toBeTrue();
    },
    { runs: 30 },
  );
});
