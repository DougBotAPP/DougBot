import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { cleanup } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

/**
 * A message whose phone notification the provider didn't confirm (docs/adr/doug-0204-notice-gatekeeper.md §6): the
 * server marks it, and one quiet line under it says so. Nothing else changes, and nothing is sent again.
 */
const message = (id: string, over: Partial<Message>): Message =>
  ({
    id,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ADA_ID },
    body: "Chegou um lead novo no WhatsApp do Comercial.",
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...over,
  }) as Message;

test("the uncertain mark is one line under the marked message; nothing on the others", async () => {
  const state = seedState();
  state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
  state.messages.push(message("unsure", { meta: { noticeUncertain: true } }), message("clean", { meta: {} }));
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(8);
  const line = (id: string) => document.querySelector(`[data-message-id="${id}"] .notice-uncertain-line`);
  expect(line("unsure")?.textContent).toBe("O aviso desta mensagem no celular pode não ter chegado.");
  expect(document.querySelector('[data-message-id="unsure"]')?.textContent).toContain(
    "Chegou um lead novo no WhatsApp do Comercial.",
  );
  expect(line("clean")).toBeNull();
});
