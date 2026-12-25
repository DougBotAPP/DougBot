import { expect, test } from "bun:test";
import type { Message } from "../src/api/types";
import { replyOf } from "../src/lib/reply";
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

test("optimized rewriteRows matches reference implementation across 250 randomized histories, prefixes and unicode", () => {
  const refChange =
    /^(?:(?:por favor|consegue|você pode|pode|poderia|quero que|só|so|agora|please|can you|could you)[, ]+)*(?:trocar?|troque|mud[ae]r?|alter[ae]r?|substitu(?:a|i|ir)|corrige|corrija|corrigir|ajust[ae]r?|reescrev[ae]r?|tir[ae]r?|remov[ae]r?|colocar?|coloque|inclu[ai]|adicion[ae]r?|deix[ae]r?|edit|replace|change|remove|rewrite|fix|swap|cambia|sustituye|quita|reemplaza)\b/iu;
  const refPlain = (m: Message) =>
    Boolean(
      m.author.type === "agent" &&
        m.author.id &&
        m.agentRunId &&
        !m.local &&
        !m.longWork &&
        !m.liveRef &&
        !m.pinned &&
        !m.actions?.length &&
        !m.reactions?.length &&
        !m.mentionedAgentIds.length &&
        m.body.trim() &&
        m.body.length <= 16000 &&
        !/::\w+\[|```/.test(m.body) &&
        Object.keys(m.meta ?? {}).every(
          (k) => k === "origins" || k === "work" || k === "speedFallback" || k === "modelStandIn" || k === "handoff",
        ),
    );
  const refEditRequest = (previous: Message, ask: Message, agent: string | null) => {
    const quote = replyOf(ask.meta);
    return Boolean(
      refPlain(previous) &&
        previous.author.id === agent &&
        ask.author.type === "person" &&
        previous.channelId === ask.channelId &&
        previous.threadId === ask.threadId &&
        (!quote || quote.messageId === previous.id) &&
        refChange.test(
          ask.body
            .trim()
            .replace(/^@\S+\s+/, "")
            .replace(/^gostei[, ]+mas\s+/i, ""),
        ) &&
        !/\b(?:outra versão|nova opção|alternativa|another version)\b/iu.test(ask.body),
    );
  };
  type TestRow = { kind: string; key: string; message?: Message };
  const refRewriteRows = (rows: TestRow[], focus?: string | null, arrived?: string): TestRow[] => {
    const result: TestRow[] = [];
    let anchor = -1;
    let previous: Message | undefined;
    let changed = false;
    for (const r of rows) {
      const m = r.kind === "message" ? r.message : undefined;
      const last = previous;
      previous = m;
      const original = result[anchor];
      const prev = original?.message;
      if (
        m &&
        last &&
        prev &&
        original &&
        prev.id !== focus &&
        m.id !== focus &&
        refPlain(m) &&
        m.channelId === last.channelId &&
        m.threadId === last.threadId &&
        refEditRequest(prev, last, m.author.id) &&
        m.body !== prev.body &&
        !last.local &&
        m.agentRunId !== prev.agentRunId &&
        !last.receipts?.handled.some((h) => h.agentId === m.author.id && h.runId && h.runId !== m.agentRunId)
      ) {
        const span = changedSpan(prev.body, m.body);
        const kept = span.left.length + span.right.length;
        if (kept >= Math.max(4, Math.max(prev.body.length, m.body.length) * 0.45)) {
          const versions = [
            ...(prev.rewrite?.versions ?? []),
            { id: prev.id, body: prev.body, ask: last.body.trim().replace(/^@\S+\s+/u, "") },
          ];
          result[anchor] = {
            ...original,
            key: r.key,
            message: { ...m, rewrite: { versions, animate: arrived === m.id } },
          };
          changed = true;
          continue;
        }
      }
      if (m?.author.type === "agent") anchor = result.length;
      else if (m?.author.type !== "person" || last?.author.type === "person") anchor = -1;
      result.push(r);
    }
    return changed ? result : rows;
  };

  // Explicit tricky prefix / Unicode cases (including NBSP leading space and accented `só` / `você pode`).
  const trickyAsks = [
    "\u00A0só troca 10 por 12",
    "SÓ MUDA o preço",
    "  @ada Gostei, mas troca 10 por 12",
    "Você pode ajustar 10 para 12",
    "por favor, pode corrigir 10 para 12",
    "Could you replace 10 with 12",
    "Cambia 10 por 12",
    "Quita o emoji",
    "Reemplaza 10 por 12",
    "Mensagem normal que começa com me",
    "Ponte para o futuro",
    "Como funciona isso?",
    "Reunião às 15h",
    "Troca por outra versão",
    "Edit into another version",
    "   ",
  ];
  for (const text of trickyAsks) {
    const rows: TestRow[] = [first, row("ask-x", text, true), next];
    expect(rewriteRows(rows, null, "next")).toEqual(refRewriteRows(rows, null, "next"));
  }

  let seed = 0xfeedface;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const agentBodies = [
    "Hoje o café sai por R$ 10 ☕",
    "Hoje o café sai por R$ 12 ☕",
    "Hoje o café sai por R$ 14 ☕",
    "Texto completamente diferente sem nada em comum",
    "```ts\nconst x = 1;\n```",
  ];

  for (let trial = 0; trial < 250; trial++) {
    const len = Math.floor(rnd() * 30);
    const rows: TestRow[] = [];
    for (let i = 0; i < len; i++) {
      if (rnd() < 0.1) {
        rows.push({ kind: "day", key: `day-${i}` });
        continue;
      }
      const isPerson = rnd() < 0.45;
      const agentId = rnd() < 0.8 ? "ada" : "atlas";
      const body = isPerson
        ? (trickyAsks[Math.floor(rnd() * trickyAsks.length)] as string)
        : (agentBodies[Math.floor(rnd() * agentBodies.length)] as string);
      const r = row(`r${trial}-${i}`, body, isPerson);
      if (!isPerson) {
        r.message.author = { type: "agent", id: agentId };
        if (rnd() < 0.1) r.message.pinned = true;
        if (rnd() < 0.1) r.message.meta = { origins: ["a"] };
        else if (rnd() < 0.08) r.message.meta = { approvalId: "ap-1" };
      } else {
        if (rnd() < 0.08) r.message.local = "pending";
        if (rnd() < 0.1 && rows.length > 0 && rows[0]?.message) {
          r.message.meta = {
            replyTo: {
              messageId: rows[0].message.id,
              threadId: null,
              author: r.message.author,
              authorName: "A",
              excerpt: "x",
            },
          };
        }
      }
      rows.push(r);
    }
    const focus = rnd() < 0.2 && rows.length > 0 ? (rows[Math.floor(rnd() * rows.length)]?.message?.id ?? null) : null;
    const arrived = rnd() < 0.3 && rows.length > 0 ? rows[rows.length - 1]?.message?.id : undefined;
    expect(rewriteRows(rows, focus, arrived)).toEqual(refRewriteRows(rows, focus, arrived));
  }
});
