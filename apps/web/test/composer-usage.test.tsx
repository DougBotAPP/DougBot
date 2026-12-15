import { afterEach, expect, test } from "bun:test";
import type { ConversationContextStatus, UsageSummary } from "@dougbot/client";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ComposerUsage } from "@/components/UsageLine";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID } from "./fake-api";
import { renderApp, renderPage, screen, settle, showIn } from "./render";

afterEach(() => cleanup());

const counts = {
  inputTokens: 3_242_318,
  outputTokens: 852_096,
  cacheReadTokens: 8_711_996,
  cacheWriteTokens: 100_000,
  tokens: 12_906_410,
};
const model = { ...counts, provider: "plan", model: "provider/model-1", plan: true, costUsd: null, price: null };
const usage: UsageSummary = { ...counts, calls: 88, estimated: false, costUsd: null, models: [model] };

function contextApi(usedTokens: number | null, effectiveWindowTokens: number | null) {
  const api = createFakeApi();
  const status: ConversationContextStatus = {
    channelId: ENG_ID,
    channelKind: "channel",
    threadId: null,
    agent: {
      id: ADA_ID,
      name: "Ada",
      handle: "ada",
      brain: "codex",
      model: "model-1",
      autoCompact: true,
      contextTokens: effectiveWindowTokens,
    },
    session: {
      id: "live",
      provider: "plan",
      compactionMode: "native",
      usedTokens,
      windowTokens: 400_000,
      effectiveWindowTokens,
      percent: null,
      compactionPending: false,
      compactionStoppedReason: null,
      compactionInstructions: null,
      updatedAt: new Date().toISOString(),
    },
    conversation: { messageCount: 12, summary: null },
  };
  const requests: unknown[] = [];
  api.sessions = {
    list: async () => ({ sessions: [] }),
    start: async () => ({ session: null }),
    messages: async () => ({ messages: [] }),
    reopen: async () => ({ session: null }),
    contextStatus: async (orgId, channelId, opts) => {
      requests.push({ orgId, channelId, ...opts });
      return structuredClone(status);
    },
  };
  return { api, status, requests };
}

async function openCard(trigger: HTMLElement) {
  await act(async () => fireEvent.click(trigger));
  await settle();
  return screen().getByRole("dialog", { name: "Uso da sessão" });
}

test("the icon beside the composer opens the exact session total and its parts without implying a quota or a charge", async () => {
  const api = createFakeApi();
  api.orgs.usageConversation = async () => usage;
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  const trigger = await screen().findByRole("button", { name: "Uso da sessão" });
  expect(trigger.matches(".channel__composer > .composer-line > .ac-composer + button")).toBe(true);
  expect(trigger.textContent).toBe("");
  expect(trigger.querySelectorAll("svg")).toHaveLength(1);
  expect(screen().queryByRole("dialog", { name: "Uso da sessão" })).toBeNull();
  const card = await openCard(trigger);
  expect(fireEvent.mouseDown(within(card).getByText("12.906.410"))).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(card.textContent).toContain("12.906.410 tokens");
  expect(card.textContent).not.toMatch(/US\$|%|Estimativa|Tarifa/);
  const rows = within(card);
  const labels = rows.getAllByRole("term").map((label) => label.textContent);
  const values = rows.getAllByRole("definition").map((value) => value.textContent);
  expect(labels).toEqual(["Entrada", "Saída", "Cache de prompt", "Modelo"]);
  expect(values).toEqual(["3.242.318", "852.096", "8.811.996", "model-1"]);
  const segments = card.querySelectorAll<HTMLElement>(".usage-card__bar > span");
  expect(Array.from(segments, (part) => Number(part.style.flexGrow))).toEqual([
    counts.inputTokens,
    counts.outputTokens,
    counts.cacheReadTokens + counts.cacheWriteTokens,
  ]);
  await act(async () => fireEvent.keyDown(card, { key: "Escape" }));
  await settle();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("a plan keeps its estimate and rates; no empty cache or repeated model heading", async () => {
  const api = createFakeApi();
  const priced = {
    ...model,
    model: `provider/${"long-model-name-".repeat(5)}v3`,
    tokens: counts.inputTokens + counts.outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 10.47,
    price: { input: 1.5, output: 5 },
  };
  api.orgs.usageConversation = async () => ({ ...priced, calls: 10, estimated: true, models: [priced] });
  const { services } = await renderPage(<ComposerUsage channelId={ENG_ID} />, { api, org: true });
  const trigger = await screen().findByRole("button", { name: "Uso da sessão" });
  expect(trigger.textContent).toBe("");
  const card = await openCard(trigger);
  expect(within(card).getByText("Estimativa")).toBeTruthy();
  expect(within(card).getByText("≈ US$ 10,47")).toBeTruthy();
  expect(card.textContent).toContain("por milhão de tokens");
  expect(card.textContent).not.toContain("Cache de prompt");
  expect(card.querySelectorAll(".usage-card__bar > span")).toHaveLength(2);
  expect(within(card).getAllByText("Modelo")).toHaveLength(1);
  await showIn(services, "ko");
  expect(trigger.getAttribute("aria-label")).toBe("세션 사용량");
  expect(card.textContent).toContain("토큰 4,094,414");
});

test("each model of a session says its own amount, a total with no price for one of them too", async () => {
  const api = createFakeApi();
  const neon = { ...model, model: "gemini-4-neon-high", costUsd: 12.5 };
  const unknown = { ...model, model: "unlisted-model" };
  api.orgs.usageConversation = async () => ({ ...usage, estimated: true, models: [neon, unknown] });
  await renderPage(<ComposerUsage channelId={ENG_ID} />, { api, org: true });
  const card = await openCard(await screen().findByRole("button", { name: "Uso da sessão" }));
  const amounts = Array.from(card.querySelectorAll(".usage-card__row-cost"), (cost) => cost.textContent);
  expect(amounts).toEqual(["≈ US$\u00a012,50"]);
});

test("an empty session leaves no usage button beside the composer", async () => {
  const api = createFakeApi();
  api.orgs.usageConversation = async () => ({ ...usage, tokens: 0, calls: 0, models: [] });
  await renderPage(<ComposerUsage channelId={ENG_ID} />, { api, org: true });
  await settle();
  expect(screen().queryByRole("button", { name: "Uso da sessão" })).toBeNull();
});

test("the life bar tracks the current agent's effective window, not the cumulative session total", async () => {
  const { api, status, requests } = contextApi(76_000, 200_000);
  api.orgs.usageConversation = async () => usage;
  const view = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(5);
  const socket = view.sockets.last();
  await act(async () => socket.open());
  await settle(2);
  const trigger = screen().getByRole("button", { name: "Uso da sessão" });
  expect(requests).toContainEqual({ orgId: ORG_ID, channelId: ENG_ID, agentId: ADA_ID, threadId: null });
  expect(trigger.matches(".channel__composer > .composer-line > .ac-composer + button")).toBe(true);
  expect(trigger.textContent).toBe("38%");
  expect(trigger.getAttribute("aria-description")).toContain("76.000 de 200.000 tokens (38%)");
  expect(trigger.querySelector<HTMLElement>(".composer-usage__life > span")?.style.width).toBe("38%");
  const card = await openCard(trigger);
  expect(card.textContent).toContain("Janela de contexto");
  expect(card.textContent).toContain("Ada");
  expect(card.textContent).toContain("76.000 de 200.000 tokens (38%)");
  expect(card.textContent).toContain("12.906.410 tokens");
  const push = async (event: Record<string, unknown>) => {
    await act(async () => socket.push({ type: "event", channelId: ENG_ID, event: { channelId: ENG_ID, ...event } }));
    await settle();
  };
  if (!status.session) throw new Error("Missing test session");
  status.session.usedTokens = 202_000;
  await push({ type: "run.finished", runId: "run-1", agentId: ADA_ID, threadId: "root-message", status: "done" });
  expect(trigger.textContent).toBe("100%");
  expect(trigger.querySelector<HTMLElement>(".composer-usage__life > span")?.style.width).toBe("100%");
  expect(card.textContent).toContain("202.000 de 200.000 tokens (100%)");
  status.session = null;
  await push({ type: "conversation.session", sessionId: "next", change: "started" });
  expect(trigger.textContent).toBe("");
  expect(card.textContent).not.toContain("Janela de contexto");
});

test("a thread can show small context usage even without the billing summary", async () => {
  const { api, requests } = contextApi(140, 200_000);
  await renderPage(<ComposerUsage channelId={ENG_ID} threadId="thread" agentId={ADA_ID} />, { api, org: true });
  const trigger = await screen().findByRole("button", { name: "Uso da sessão" });
  expect(requests).toContainEqual({ orgId: ORG_ID, channelId: ENG_ID, agentId: ADA_ID, threadId: "thread" });
  expect(trigger.textContent).toBe("<1%");
  const card = await openCard(trigger);
  expect(card.textContent).toContain("140 de 200.000 tokens (<1%)");
  expect(card.querySelector(".usage-card__total")).toBeNull();
});

test.each([
  [0, 200_000, "0%"],
  [null, 200_000, ""],
  [500, null, ""],
  [500, 0, ""],
] as const)("context %s / %s distinguishes zero from unavailable", async (used, limit, text) => {
  const { api } = contextApi(used, limit);
  api.orgs.usageConversation = async () => usage;
  await renderPage(<ComposerUsage channelId={ENG_ID} agentId={ADA_ID} />, { api, org: true });
  await settle();
  const trigger = screen().getByRole("button", { name: "Uso da sessão" });
  expect(trigger.textContent).toBe(text);
  expect(trigger.querySelector(".composer-usage__life > span")).toBeNull();
});
