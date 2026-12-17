import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ConversationSession, SessionSummary } from "@dougbot/client";
import { cleanup } from "@testing-library/react";
import { SessionSummaryCard, SessionsDialog } from "@/components/ConversationPill";
import { createFakeApi, GENERAL_ID, seedState } from "./fake-api";
import { renderPage, settle } from "./render";

afterEach(() => cleanup());

const session = (summary: Partial<SessionSummary> & Pick<SessionSummary, "status">): ConversationSession => ({
  id: "s-1",
  startedAt: new Date(Date.now() - 3_600_000).toISOString(),
  endedAt: new Date().toISOString(),
  current: false,
  title: "Anota: reunião às 15h",
  messages: 4,
  spans: [],
  heldRunIds: [],
  continuesId: null,
  summary: { title: null, text: null, decisions: [], openItems: [], files: [], ...summary },
});

const show = async (s: ConversationSession) => {
  cleanup();
  await renderPage(<SessionSummaryCard session={s} />, { api: createFakeApi(seedState()), org: true });
  await settle(2);
  return document.body.textContent ?? "";
};

// docs/adr/doug-0056-conversation-sessions.md: a closed session's summary says it is being written while the job runs,
// one quiet line when it couldn't be (the job keeps trying), and the summary once written.
test("a closed session's summary: writing, then a quiet line when it failed, then the summary", async () => {
  expect(await show(session({ status: "pending" }))).toContain("Escrevendo o resumo desta sessão…");
  const failed = await show(session({ status: "failed" }));
  expect(failed).toContain("Não deu para escrever o resumo desta sessão. As mensagens estão todas aqui.");
  expect(failed).not.toContain("Escrevendo");
  const done = await show(
    session({ status: "done", title: "Reunião", text: "Ana marcou a reunião.", decisions: ["15h"] }),
  );
  expect(done).toContain("Ana marcou a reunião.");
  expect(done).toContain("Decidido");
});

test("SessionsDialog deduplicates empty reopenings, preserves distinct branches, and shows visible message counts", async () => {
  const EPOCH = "1970-01-01T00:00:00.000Z";
  const atMin = (m: number) => new Date(Date.UTC(2026, 11, 15, 12, m)).toISOString();
  const longTitle = "Analisar o relatório financeiro trimestral completo e preparar resumo executivo para a diretoria";
  const state = seedState();
  const api = createFakeApi(state);
  api.sessions ??= {
    list: async () => ({ sessions: [] }),
    start: async () => ({ session: null }),
    messages: async () => ({ messages: [] }),
    reopen: async () => ({ session: null }),
  };
  api.sessions = {
    ...api.sessions,
    list: async () => ({
      sessions: [
        {
          id: "b-current",
          startedAt: atMin(40),
          endedAt: null,
          current: true,
          title: "Conversa B",
          messages: 2,
          ownMessages: 0,
          spans: [{ from: atMin(10), until: atMin(20) }],
          heldRunIds: [],
          continuesId: "b",
        },
        {
          id: "a-empty-peek",
          startedAt: atMin(30),
          endedAt: atMin(40),
          current: false,
          title: longTitle,
          messages: 0,
          spans: [{ from: EPOCH, until: atMin(10) }],
          heldRunIds: [],
          continuesId: null,
        },
        {
          id: "br2",
          startedAt: atMin(25),
          endedAt: atMin(30),
          current: false,
          title: "Ramo 2: mídia paga",
          messages: 3,
          ownMessages: 1,
          spans: [{ from: EPOCH, until: atMin(10) }],
          heldRunIds: [],
          continuesId: null,
        },
        {
          id: "b",
          startedAt: atMin(10),
          endedAt: atMin(20),
          current: false,
          title: "Conversa B",
          messages: 2,
          ownMessages: 2,
          spans: [],
          heldRunIds: [],
          continuesId: null,
        },
        {
          id: null,
          startedAt: atMin(0),
          endedAt: atMin(10),
          current: false,
          title: longTitle,
          messages: 4,
          ownMessages: 4,
          spans: [],
          heldRunIds: [],
          continuesId: null,
        },
      ],
    }),
  };

  await renderPage(<SessionsDialog channelId={GENERAL_ID} onClose={() => {}} />, { api, org: true });
  await settle(4);

  const rows = [...document.querySelectorAll<HTMLButtonElement>(".vd-sessions__row")];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.getAttribute("title")).toBe("Ramo 2: mídia paga");
  expect(rows[0]?.querySelector(".vd-sessions__title")?.textContent).toBe("Ramo 2: mídia paga");
  expect(rows[0]?.querySelector(".vd-sessions__meta")?.textContent).toContain("3 mensagens");
  expect(document.body.textContent).not.toContain("0 mensagens");
});
