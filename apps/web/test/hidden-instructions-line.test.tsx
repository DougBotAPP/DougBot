import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { cleanup } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

/**
 * Pages that hid instructions for AI agents (ADR 0117, addendum): the line under the reply, also what CI's geometry
 * check lays out at 1280 and 320, with the most and longest sites one reply names.
 */
const SITES = [
  "a-very-long-subdomain-name-of-a-shop.marketplace-example.com.br",
  "exemplo.com",
  "xn--exemplo-6va.example.org",
  "docs.example.net",
  "blog.example.io",
];

const message = (id: string, over: Partial<Message>): Message =>
  ({
    id,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ADA_ID },
    body: "Comparei os preços: a caneca azul sai por R$ 10,00.",
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...over,
  }) as Message;

async function open() {
  const state = seedState();
  // The default: the steps folded, so long work gets its card.
  const org = state.me?.organizations[0];
  if (org) org.showActivity = false;
  state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
  state.messages.push(
    message("hid", { meta: { hiddenInstructions: SITES } }),
    // Long work's card keeps it in sight too.
    message("card", {
      agentRunId: "r-card",
      meta: { hiddenInstructions: ["exemplo.com"], work: { steps: 4, calls: [], durationMs: 420_000 } },
    }),
    message("clean", { meta: {} }),
    message("person", { author: { type: "person", id: "u-walter" }, meta: { hiddenInstructions: ["exemplo.com"] } }),
  );
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(8);
  return (id: string) => document.querySelector(`[data-message-id="${id}"]`) as HTMLElement;
}

describe("the line about pages that hid instructions", () => {
  test("under the agent's reply, naming every site, never folded; nothing on other messages", async () => {
    const row = await open();
    const line = row("hid").querySelector(".hidden-line");
    for (const site of SITES) expect(line?.textContent).toContain(site);
    expect(row("card").querySelector(".reply-card")).not.toBeNull();
    expect(row("card").querySelector(".hidden-line")?.textContent).toContain("exemplo.com");
    expect(row("card").querySelector(".reply-card .hidden-line")).toBeNull();
    expect(row("clean").querySelector(".hidden-line")).toBeNull();
    expect(row("person").querySelector(".hidden-line")).toBeNull();
  });
});
