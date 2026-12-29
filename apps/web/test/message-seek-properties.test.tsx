import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { act, cleanup, waitFor } from "@testing-library/react";
import { ADA_ID, createFakeApi, GENERAL_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(cleanup);

test("the last permitted page may still contain the linked message", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  const message = (i: number): Message => ({
    id: `msg-${i}`,
    channelId: GENERAL_ID,
    threadId: null,
    author: { type: "agent", id: ADA_ID },
    body: `History ${i}`,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date(Date.UTC(2026, 1, 1) + i * 1000).toISOString(),
  });
  const initial = Array.from({ length: 100 }, (_, i) => message(100 + i));
  const last = Promise.withResolvers<void>();
  let pages = 0;
  const load = api.chat.messages.bind(api.chat);
  api.chat.messages = async (org, channel, options) => {
    if (channel !== GENERAL_ID || options?.threadId) return load(org, channel, options);
    if (!options?.before) return initial;
    const page = ++pages;
    if (page === 25) await last.promise;
    // Overlapping history keeps the DOM small while exercising all 25 requests.
    const row = message(100 - page);
    return Array.from({ length: options.limit ?? 200 }, () => row);
  };
  try {
    await renderApp(`/org/${ORG_ID}/c/${GENERAL_ID}?m=msg-75`, { api });
    await waitFor(() => expect(pages).toBe(25), { timeout: 10000 });
    await settle(4);
    await act(async () => {
      last.resolve();
    });
    await settle(8);
    expect(document.querySelector('article[data-message-id="msg-75"]')).toBeTruthy();
    expect(document.querySelector('article[data-message-id="msg-75"]')?.classList.contains("ac-msg--focus")).toBe(true);
    expect(pages).toBe(25);
  } finally {
    last.resolve();
  }
}, 20000);
