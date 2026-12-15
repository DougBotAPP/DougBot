import { expect, test } from "bun:test";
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
