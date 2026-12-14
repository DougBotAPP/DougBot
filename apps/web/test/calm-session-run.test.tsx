import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ActiveRun, ConversationSession } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, LODI_ID, ORG_ID, seedDm, seedState, withRightHand } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

const session = (startedAt: string): ConversationSession => ({
  id: crypto.randomUUID(),
  startedAt,
  endedAt: null,
  current: true,
  title: null,
  messages: 0,
  spans: [],
  heldRunIds: [],
  continuesId: null,
});

async function open() {
  const state = withRightHand(seedState());
  const org = state.me?.organizations[0];
  if (org) {
    org.showActivity = false;
    org.mode = "personal";
  }
  const dmId = seedDm(state, { type: "agent", id: LODI_ID });
  state.activeRuns = {
    [dmId]: [
      {
        runId: "run-calm-1",
        agentId: LODI_ID,
        channelId: dmId,
        status: "running",
        startedAt: new Date().toISOString(),
        threadId: null,
      } as unknown as ActiveRun,
    ],
  };
  const api = createFakeApi(state);
  const current = session(new Date(Date.now() - 60 * 60_000).toISOString());
  api.sessions = {
    list: async () => ({ sessions: [current] }),
    start: async () => ({ session: current }),
    messages: async () => ({ messages: [] }),
    reopen: async () => ({ session: null }),
  };
  const r = await renderApp(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, { api });
  const socket = r.sockets.last();
  await act(async () => socket.open());
  await settle(10);
  const emit = (event: Record<string, unknown>) =>
    act(async () =>
      socket.push({
        type: "event",
        channelId: dmId,
        event: { channelId: dmId, threadId: null, runId: "run-calm-1", agentId: LODI_ID, ...event },
      }),
    );
  return { state, emit };
}

const calm = () => document.querySelector(".calm-typing") as HTMLElement;

describe("calm chat's quiet line and the session it belongs to", () => {
  test("just the dots and time, with the one stop in the empty composer", async () => {
    const { state } = await open();
    expect(calm().querySelectorAll(".calm-typing__dots > span")).toHaveLength(3);
    expect(calm().querySelector(".ac-avatar, img, svg, button")).toBeNull();
    expect(within(calm()).getByRole("timer").textContent).toMatch(/^\d+:\d\d$/);
    expect(within(calm()).getByRole("status").classList.contains("ac-visually-hidden")).toBe(true);
    const stop = document.querySelector('.ac-composer__send[data-mode="stop"]') as HTMLElement;
    expect(stop.getAttribute("aria-label")).toStartWith("Parar");
    fireEvent.click(stop);
    await settle();
    expect(state.calls.filter((call) => call.method === "agents.cancelRun")).toHaveLength(1);
  });

  test("the whole indicator opens live details on demand and a new run starts closed", async () => {
    const { emit } = await open();
    const text = `Checking the selected document ${"x".repeat(240)}`;
    await emit({ type: "agent.reasoning", text });
    expect(document.body.textContent).not.toContain(text);
    const toggle = within(calm()).getByRole("button", { name: "Ver detalhes" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle.querySelector(".calm-typing__dots") as HTMLElement);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".calm-reasoning")?.textContent).toContain(text);
    await emit({ type: "agent.reasoning", text: " again" });
    expect(document.querySelector(".calm-reasoning")?.textContent).toContain(`${text} again`);
    fireEvent.click(within(calm()).getByRole("button", { name: "Ocultar detalhes" }));
    expect(document.querySelector(".calm-reasoning")).toBeNull();
    fireEvent.click(within(calm()).getByRole("timer"));
    expect(document.querySelector(".calm-reasoning")).not.toBeNull();
    await emit({ type: "agent.thinking", runId: "run-calm-2" });
    await emit({ type: "agent.reasoning", runId: "run-calm-2", text: "Another document" });
    await emit({ type: "agent.idle" });
    expect(within(calm()).getByRole("button").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".calm-reasoning")).toBeNull();
  });
});
