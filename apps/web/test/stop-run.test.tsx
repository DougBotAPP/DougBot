import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { join } from "node:path";
import type { LiveRun, Message, WorkView } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import type { TFunction } from "i18next";
import { useState } from "react";
import { HOVER_OPEN_MS } from "@/components/ProfileCard";
import { runContext } from "@/components/StopRun";
import { CalmTyping } from "@/components/WorkingLine";
import { createI18n } from "@/i18n";
import { requestAgentPanel } from "@/lib/agent-panel-ask";
import { atRule, declarations, topLevel } from "./built-css";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedLegacyState, seedState } from "./fake-api";
import { headerSearchBox, renderApp, renderPage, screen, settle } from "./render";

afterEach(() => cleanup());

const ids = { threadId: null, runId: "r-live", agentId: ADA_ID };

const open = async (
  configure?: (s: ReturnType<typeof seedState>) => void,
  patch?: (api: ReturnType<typeof createFakeApi>) => void,
) => {
  const state = seedLegacyState();
  configure?.(state);
  const api = createFakeApi(state);
  patch?.(api);
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(5);
  const socket = r.sockets.last();
  await act(async () => socket.open());
  await settle(2);
  const ev = (event: Record<string, unknown>) =>
    act(async () => socket.push({ type: "event", channelId: ENG_ID, event: { channelId: ENG_ID, ...event } }));
  return { state, ev };
};
const cancels = (state: ReturnType<typeof seedState>) => state.calls.filter((c) => c.method === "agents.cancelRun");
const esc = () => act(async () => fireEvent.keyDown(window, { key: "Escape" }));

describe("Parar is immediate", () => {
  test("at work with no row: its quiet line under the messages, no stop on it; the composer's stop is one click", async () => {
    const { state, ev } = await open((s) => {
      const ada = s.agents.find((a) => a.id === ADA_ID);
      if (ada) (ada as { appearance?: unknown }).appearance = { color: "amber", accessory: "hat" };
    });
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(3);
    // At work it has no row: its line under the last message speaks for it (docs/adr/doug-0055-redesign-vidro.md).
    const line = () => document.querySelector(".vd-inl") as HTMLElement;
    expect(line().querySelector(".vd-inl__text")?.textContent).toBe("Ada · Pensando");
    expect(within(line()).queryByRole("button", { name: /Parar/ })).toBeNull();
    await act(() => new Promise((r) => setTimeout(r, 2100)));
    await ev({ type: "agent.typing", ...ids });
    await settle(3);
    expect(line().querySelector(".vd-inl__text")?.textContent).toBe("Ada · Escrevendo");
    // Its stop is the composer's (and the pane's), one click, nothing asked.
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Parar a Ada" })));
    await settle(2);
    expect(screen().queryByRole("dialog")).toBeNull();
    expect(cancels(state)).toHaveLength(1);
  });

  test("the send button turns into stop with an empty box; one click stops, nothing asked", async () => {
    const { state, ev } = await open();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await ev({ type: "agent.typing", ...ids });
    await settle(2);
    const stop = screen().getByRole("button", { name: "Parar a Ada" });
    expect(stop.getAttribute("data-mode")).toBe("stop");
    await act(async () => fireEvent.click(stop));
    await settle(2);
    expect(screen().queryByRole("dialog")).toBeNull();
    expect(cancels(state)).toHaveLength(1);
  });

  test("while the cancel is pending the stop reads Parando… and is disabled; run.canceled then clears it, nothing asked", async () => {
    let release = () => {};
    let asked = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { state, ev } = await open(undefined, (api) => {
      const cancel = api.agents.cancelRun.bind(api.agents);
      api.agents.cancelRun = async (...args) => {
        asked += 1;
        await gate;
        return cancel(...args);
      };
    });
    await ev({ type: "agent.run", ...ids, status: "running" });
    await ev({ type: "agent.typing", ...ids });
    await settle(2);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Parar a Ada" })));
    await settle(2);
    // No confirmation dialog: the label and the disabled state carry the wait until the run is actually canceled.
    expect(screen().queryByRole("dialog")).toBeNull();
    const pending = screen().getByRole("button", { name: "Parando…" }) as HTMLButtonElement;
    expect(pending.disabled).toBe(true);
    expect(pending.getAttribute("data-stopping")).toBe("true");
    expect(pending.getAttribute("data-mode")).toBe("stop");
    await act(async () => fireEvent.click(pending));
    await settle(2);
    expect(asked).toBe(1);
    await act(async () => release());
    await settle(2);
    expect(cancels(state)).toHaveLength(1);
    await ev({ type: "run.canceled", ...ids, byUserId: "u-walter" });
    await settle(2);
    expect(screen().queryByRole("button", { name: "Parando…" })).toBeNull();
    expect(screen().queryByRole("button", { name: "Parar a Ada" })).toBeNull();
  });

  test("Esc never stops an agent: not from the page, not from the empty composer", async () => {
    const { state, ev } = await open();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(2);
    await esc();
    await settle(2);
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    box.focus();
    await act(async () => fireEvent.keyDown(box, { key: "Escape" }));
    await settle(2);
    expect(cancels(state)).toHaveLength(0);
    // Its button still does, and offers no key.
    const stop = screen().getByRole("button", { name: "Parar a Ada" });
    expect(stop.getAttribute("title") ?? "").not.toContain("Esc");
    await act(async () => fireEvent.click(stop));
    await settle(2);
    expect(cancels(state)).toHaveLength(1);
  });

  test("Esc that closes a card opened under the pointer stops nothing and goes no further", async () => {
    const { state, ev } = await open();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(2);
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    box.focus();
    const face = screen().getAllByRole("button", { name: "Perfil de Ada" })[0] as HTMLElement;
    await act(async () => fireEvent.pointerEnter(face, { pointerType: "mouse" }));
    await act(() => new Promise((r) => setTimeout(r, HOVER_OPEN_MS + 100)));
    await settle(2);
    const card = () => screen().queryByRole("dialog", { name: "Perfil" });
    expect(card()).not.toBeNull();
    expect(document.activeElement === box).toBe(true);
    // What the page's own Esc handlers (an inbox reply that closes) would see.
    const reached: string[] = [];
    const onKey = (e: KeyboardEvent) => reached.push(e.key);
    window.addEventListener("keydown", onKey);
    try {
      await act(async () => fireEvent.keyDown(box, { key: "Escape" }));
      await settle(2);
      expect(card()).toBeNull();
      expect(cancels(state)).toHaveLength(0);
      expect(reached).toEqual([]);
    } finally {
      window.removeEventListener("keydown", onKey);
    }
  });

  test("Esc in the conversation's search stops nothing, the second one neither", async () => {
    const { state, ev } = await open();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(2);
    const search = headerSearchBox();
    search.focus();
    await act(async () => fireEvent.change(search, { target: { value: "login" } }));
    await settle(2);
    await act(async () => fireEvent.keyDown(search, { key: "Escape" }));
    await settle(2);
    await act(async () => fireEvent.keyDown(search, { key: "Escape" }));
    await settle(2);
    expect(cancels(state)).toHaveLength(0);
  });

  test("Esc in a field of the agent's page in the panel stops nothing under it", async () => {
    const { state, ev } = await open();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await act(async () => requestAgentPanel(ADA_ID, "settings"));
    await settle(6);
    const panel = screen().getByRole("complementary", { name: "Perfil da Ada" });
    const field = panel.querySelector("input, textarea") as HTMLElement;
    field.focus();
    await act(async () => fireEvent.keyDown(field, { key: "Escape" }));
    await settle(2);
    expect(cancels(state)).toHaveLength(0);
    expect(screen().getByRole("complementary", { name: "Perfil da Ada" })).toBeTruthy();
  });

  test("typing while it works: ↵ joins, ⌘↵ / Ctrl↵ stops and sends, with no row of options above the box", async () => {
    const { state, ev } = await open();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(2);
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    await act(async () => fireEvent.change(box, { target: { value: "olha o refresh" } }));
    expect(screen().queryByRole("radiogroup", { name: /Como mandar/ })).toBeNull();
    await act(async () => fireEvent.keyDown(box, { key: "Enter", ctrlKey: true }));
    await settle(3);
    const posts = state.calls.filter((c) => c.method === "chat.post").map((c) => c.args[2] as { steer?: string });
    expect(posts.at(-1)?.steer).toBe("now");
    await act(async () => fireEvent.change(box, { target: { value: "e o login" } }));
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    await settle(3);
    const again = state.calls.filter((c) => c.method === "chat.post").map((c) => c.args[2] as { steer?: string });
    expect(again.at(-1)?.steer).toBeUndefined();
  });

  test("a member who may not stop it still stops and sends with ⌘↵ / Ctrl↵; there is no stop button", async () => {
    const { state, ev } = await open((s) => {
      const o = s.me?.organizations[0];
      if (o) o.role = "member";
    });
    // Someone else's message in the channel started it (not mine), on an agent owned by João.
    await ev({ type: "agent.run", ...ids, triggerMessageId: "m-1", status: "running" });
    await settle(2);
    expect(screen().queryByRole("button", { name: "Parar a Ada" })).toBeNull();
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    await act(async () => fireEvent.change(box, { target: { value: "olha o refresh" } }));
    await act(async () => fireEvent.keyDown(box, { key: "Enter", ctrlKey: true }));
    await settle(3);
    const posts = state.calls.filter((c) => c.method === "chat.post").map((c) => c.args[2] as { steer?: string });
    expect(posts.at(-1)?.steer).toBe("now");
    await esc();
    await settle(2);
    expect(cancels(state)).toHaveLength(0);
  });

  test("the context line: code for N min, a tool, writing, thinking", () => {
    const i18n = createI18n("pt-BR");
    const t = i18n.t.bind(i18n) as TFunction;
    const base: LiveRun = {
      runId: "r",
      agentId: "a",
      channelId: "c",
      threadId: "t",
      status: "thinking",
      startedAt: 0,
    };
    const call = (tool: string, code: boolean) => ({
      kind: "call" as const,
      id: "x",
      tool,
      connector: null,
      detail: null,
      code: code ? { language: "bash", source: "ls" } : null,
      output: [],
      running: true,
      since: 0,
    });
    expect(runContext(t, { ...base, work: [call("run_code", true)] }, 2 * 60_000)).toBe("rodando código há 2 min");
    expect(runContext(t, { ...base, status: "running" }, 1000)).toBe("escrevendo a resposta");
    expect(runContext(t, base, 10_000)).toBe("pensando há menos de 1 min");
  });
});

describe("one Stop per run: the line never duplicates the composer's (doug-0226 follow-up)", () => {
  const calm = (configure?: (s: ReturnType<typeof seedState>) => void) => {
    const state = seedState();
    state.me!.organizations[0]!.showActivity = false;
    configure?.(state);
    return openWithState(state);
  };
  const openWithState = async (
    state: ReturnType<typeof seedState>,
    path = `/org/${ORG_ID}/c/${ENG_ID}?thread=null`,
  ) => {
    const r = await renderApp(path, { api: createFakeApi(state) });
    await settle(5);
    const socket = r.sockets.last();
    await act(async () => socket.open());
    await settle(2);
    const channelId = state.messages[0]?.channelId ?? ENG_ID;
    const ev = (event: Record<string, unknown>) =>
      act(async () =>
        socket.push({ type: "event", channelId, event: { channelId, ...(event as Record<string, unknown>) } }),
      );
    return { state, ev };
  };

  test("calm working line hides its Stop when the composer shows the same run; a draft keeps the composer's Stop", async () => {
    const { state, ev } = await calm();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(4);
    expect(document.querySelector(".calm-typing")).not.toBeNull();
    expect(document.querySelector(".calm-typing button.stop-run")).toBeNull();
    const composerStop = document.querySelector(".ac-composer__stop") as HTMLButtonElement | null;
    expect(composerStop).not.toBeNull();
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    await act(async () => fireEvent.change(box, { target: { value: "segue o plano" } }));
    await settle(2);
    // With text the send button is Send, and the composer's dedicated Stop stays beside it (never the line's duplicate).
    expect(document.querySelector(".ac-composer__stop")).not.toBeNull();
    expect(document.querySelector(".calm-typing button.stop-run")).toBeNull();
    await act(async () => fireEvent.click(document.querySelector(".ac-composer__stop") as HTMLElement));
    await settle(2);
    expect(cancels(state)).toHaveLength(1);
  });

  test("two agents at once: composer and line each keep a visible Stop for their own run", async () => {
    const { state, ev } = await calm();
    await ev({
      type: "agent.run",
      runId: "r-ada",
      agentId: ADA_ID,
      threadId: null,
      status: "running",
      startedAt: new Date(Date.now() - 5000).toISOString(),
    });
    await settle(2);
    await ev({
      type: "agent.run",
      runId: "r-atlas",
      agentId: ATLAS_ID,
      threadId: null,
      status: "running",
      startedAt: new Date().toISOString(),
    });
    await settle(4);
    const lineStop = document.querySelector(".calm-typing button.stop-run") as HTMLElement | null;
    const composerStop = document.querySelector(".ac-composer__stop") as HTMLElement | null;
    expect(lineStop).not.toBeNull();
    expect(composerStop).not.toBeNull();
    expect(lineStop?.getAttribute("aria-label")).toBe("Parar a Ada");
    expect(composerStop?.getAttribute("aria-label")).toBe("Parar o Atlas");
    await act(async () => fireEvent.click(lineStop as HTMLElement));
    await settle(2);
    const first = state.calls.filter((c) => c.method === "agents.cancelRun").map((c) => c.args[1]);
    expect(first).toHaveLength(1);
    await act(async () => fireEvent.click(composerStop as HTMLElement));
    await settle(2);
    const both = state.calls.filter((c) => c.method === "agents.cancelRun").map((c) => c.args[1]);
    expect(new Set(both)).toEqual(new Set(["r-ada", "r-atlas"]));
  });

  test("thread view: the run keeps a Stop (composer or line), never none and never duplicated", async () => {
    const state = seedState();
    state.me!.organizations[0]!.showActivity = false;
    const { ev } = await openWithState(state, `/org/${ORG_ID}/c/${ENG_ID}?thread=m-1`);
    await ev({ type: "agent.run", runId: "r-thread", agentId: ADA_ID, threadId: "m-1", status: "running" });
    await settle(4);
    const stops = document.querySelectorAll(".ac-composer__stop, .calm-typing button.stop-run, .stop-run");
    expect(stops.length).toBeGreaterThanOrEqual(1);
    // The composer's Stop and a line Stop for the same run never both show.
    if (document.querySelector(".ac-composer__stop")) {
      expect(document.querySelectorAll(".calm-typing button.stop-run")).toHaveLength(0);
    }
  });

  const backgroundWork = (runId: string, title = "Pesquisa QA Stop"): WorkView => ({
    id: "w-panel",
    agentId: ADA_ID,
    channelId: ENG_ID,
    title,
    status: "live",
    state: "working",
    how: "agent",
    anchorMessageId: "anchor",
    threadId: "anchor",
    homeThreadId: null,
    runId,
    requestedByUserId: "u-walter",
    startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    finishedAt: null,
    nextUpdateAt: null,
    estimateAt: null,
    lastUpdate: null,
    question: null,
    plan: [],
    issue: null,
    resultMessageId: null,
    queuePosition: null,
    pausedUntil: null,
    canceledByUserId: null,
    errorCode: null,
  });
  const anchorMessage = (longWork: WorkView): Message =>
    ({
      id: "anchor",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ADA_ID },
      body: "Vou cuidar disso.",
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: new Date().toISOString(),
      longWork,
    }) as Message;

  test("same run in the thread panel: its work-strip Stop is the only one, the channel strip hides its duplicate", async () => {
    const state = seedState();
    const org = state.me?.organizations[0];
    if (org) org.showActivity = false;
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    state.messages.push(anchorMessage(backgroundWork("r1")));
    const { ev } = await openWithState(state, `/org/${ORG_ID}/c/${ENG_ID}?thread=anchor`);
    await ev({
      type: "agent.run",
      runId: "r1",
      agentId: ADA_ID,
      threadId: "anchor",
      status: "running",
      startedAt: new Date(Date.now() - 5000).toISOString(),
    });
    await settle(5);
    const panelStrip = document.querySelector(".thread-panel .active-work-strip") as HTMLElement;
    expect(panelStrip).toBeTruthy();
    const channelStrip = document.querySelector("main .active-work-strip") as HTMLElement;
    expect(channelStrip).toBeTruthy();
    expect(channelStrip.querySelector(".stop-run")).toBeNull();
    const stops = document.querySelectorAll(".ac-composer__stop, .stop-run");
    expect(stops).toHaveLength(1);
    const workStop = panelStrip.querySelector(".stop-run") as HTMLButtonElement;
    expect(workStop.getAttribute("aria-label")).toBe("Parar trabalho: Pesquisa QA Stop");
    await act(async () => fireEvent.click(workStop));
    await settle(2);
    expect(state.calls.filter((c) => c.method === "agents.cancelRun").map((c) => c.args[1])).toEqual(["r1"]);
  });

  test("work born in the channel (home thread null), opened by its anchor: one Stop inside the panel and none repeated in the channel", async () => {
    const state = seedState();
    state.me!.organizations[0]!.showActivity = false;
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    state.messages.push(anchorMessage(backgroundWork("r1")));
    await openWithState(state, `/org/${ORG_ID}/c/${ENG_ID}?thread=anchor`);
    await settle(5);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel).toBeTruthy();
    const panelStops = panel.querySelectorAll(".stop-run");
    expect(panelStops).toHaveLength(1);
    expect(document.querySelectorAll(".stop-run")).toHaveLength(1);
    expect(panel.querySelector(".active-work-strip")?.textContent).toContain("Pesquisa QA Stop");
    await act(async () => fireEvent.click(panelStops[0] as HTMLElement));
    await settle(2);
    expect(cancels(state).map((c) => c.args[1])).toEqual(["r1"]);
  });

  test("closing the panel returns the channel Stop, one for the work", async () => {
    const state = seedState();
    state.me!.organizations[0]!.showActivity = false;
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    state.messages.push(anchorMessage(backgroundWork("r1")));
    await openWithState(state, `/org/${ORG_ID}/c/${ENG_ID}?thread=anchor`);
    await settle(5);
    expect(document.querySelectorAll(".stop-run")).toHaveLength(1);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Fechar a thread" })));
    await settle(5);
    expect(document.querySelector(".thread-panel")).toBeNull();
    const stops = document.querySelectorAll(".stop-run");
    expect(stops).toHaveLength(1);
    expect(document.querySelector("main .active-work-strip .stop-run")).toBeTruthy();
  });

  test("technical view keeps one Stop per work: the panel's strip owns it and the channel keeps no duplicate", async () => {
    const state = seedState();
    state.me!.organizations[0]!.showActivity = true;
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    state.messages.push(anchorMessage(backgroundWork("r1")));
    await openWithState(state, `/org/${ORG_ID}/c/${ENG_ID}?thread=anchor`);
    await settle(5);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel.querySelectorAll(".stop-run")).toHaveLength(1);
    expect(document.querySelectorAll(".stop-run")).toHaveLength(1);
  });

  test("an unrelated side conversation does not show the work and the channel keeps its own Stop", async () => {
    const state = seedState();
    state.me!.organizations[0]!.showActivity = false;
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    state.messages.push(
      {
        id: "other",
        channelId: ENG_ID,
        threadId: null,
        author: { type: "person", id: "u-joao" },
        body: "Assunto separado",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: new Date().toISOString(),
      } as Message,
      anchorMessage(backgroundWork("r1")),
    );
    await openWithState(state, `/org/${ORG_ID}/c/${ENG_ID}?thread=other`);
    await settle(5);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel.querySelectorAll(".stop-run")).toHaveLength(0);
    const channelStops = document.querySelectorAll(
      "main .stop-run, .shell__main .stop-run:not(.thread-panel .stop-run)",
    );
    expect(channelStops.length).toBeGreaterThanOrEqual(1);
  });

  test("archived panel cannot stop: the channel keeps its Stop instead of losing it", async () => {
    const state = seedState();
    state.me!.organizations[0]!.showActivity = false;
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    state.messages.push(anchorMessage(backgroundWork("r1")));
    const api = createFakeApi(state);
    const getThread = api.threads.get.bind(api.threads);
    api.threads.get = async (orgId, threadId) => ({
      ...(await getThread(orgId, threadId)),
      state: "archived" as const,
      archivedAt: new Date().toISOString(),
    });
    const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?thread=anchor`, { api });
    await settle(5);
    const socket = r.sockets.last();
    await act(async () => socket.open());
    await settle(2);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel.querySelectorAll(".stop-run")).toHaveLength(0);
    expect(document.querySelectorAll(".stop-run")).toHaveLength(1);
  });

  test("two different runs in channel strip and thread panel: both Stops stay and each cancels its own run", async () => {
    const state = seedState();
    const org = state.me?.organizations[0];
    if (org) org.showActivity = false;
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    state.messages.push(anchorMessage(backgroundWork("r1")));
    const { ev } = await openWithState(state, `/org/${ORG_ID}/c/${ENG_ID}?thread=anchor`);
    await ev({
      type: "agent.run",
      runId: "r1",
      agentId: ADA_ID,
      threadId: null,
      status: "running",
      startedAt: new Date(Date.now() - 6000).toISOString(),
    });
    await ev({
      type: "agent.run",
      runId: "r2",
      agentId: ATLAS_ID,
      threadId: "anchor",
      status: "running",
      startedAt: new Date(Date.now() - 4000).toISOString(),
    });
    await settle(5);
    const stripStop = document.querySelector(".active-work-strip .stop-run") as HTMLButtonElement;
    const panelStop = document.querySelector(".ac-composer__stop") as HTMLButtonElement;
    expect(stripStop).toBeTruthy();
    expect(panelStop).toBeTruthy();
    expect(stripStop.getAttribute("aria-label")).toBe("Parar trabalho: Pesquisa QA Stop");
    expect(panelStop.getAttribute("aria-label")).toBe("Parar o Atlas");
    await act(async () => fireEvent.click(stripStop));
    await settle(2);
    await act(async () => fireEvent.click(panelStop));
    await settle(2);
    expect(state.calls.filter((c) => c.method === "agents.cancelRun").map((c) => c.args[1])).toEqual(["r1", "r2"]);
  });

  test("without a composer Stop, the line keeps the only Stop and shows Parando… while stopping", async () => {
    let stops = 0;
    function Probe() {
      const [stopping, setStopping] = useState(false);
      const run = {
        runId: "r-line",
        agentId: ADA_ID,
        channelId: ENG_ID,
        threadId: null,
        status: "running",
        startedAt: Date.now(),
        stopping,
      } as unknown as LiveRun;
      const onStop = () => {
        stops++;
        setStopping(true);
      };
      return (
        <CalmTyping
          agentId={ADA_ID}
          label="Ada está trabalhando"
          liveRun={run}
          now={Date.now()}
          run={run}
          onStop={onStop}
        />
      );
    }
    await renderPage(<Probe />, { api: createFakeApi(seedState()), org: true });
    await settle(2);
    const stop = document.querySelector(".calm-typing button.stop-run") as HTMLButtonElement;
    expect(stop).not.toBeNull();
    expect(stop.getAttribute("aria-label")).toBe("Parar a Ada");
    expect(stop.getAttribute("title")).toBe("Parar a Ada");
    await act(async () => fireEvent.click(stop));
    expect(stops).toBe(1);
    await settle(2);
    const pending = document.querySelector(".calm-typing button.stop-run") as HTMLButtonElement;
    expect(pending.disabled).toBe(true);
    expect(pending.getAttribute("aria-label")).toBe("Parando…");
    expect(pending.getAttribute("data-stopping")).toBe("true");
  });

  test("Stop is a gray glass circle with the red square and a 44px touch target", async () => {
    const ROOT = join(import.meta.dir, "../../..");
    const raw = (
      await Promise.all([
        Bun.file(join(ROOT, "apps/web/src/layout.css")).text(),
        Bun.file(join(ROOT, "apps/web/src/components/reply-card.css")).text(),
      ])
    ).join("\n");
    const css = topLevel(raw);
    const last = (selector: string, property: string) =>
      declarations(css, selector)
        .filter(([p]) => p === property)
        .at(-1)?.[1];
    expect(last(".stop-run", "border-radius")).toBe("999px");
    expect(last(".stop-run", "background")).toBe("var(--dg-pill, var(--vd-pill, var(--raised)))");
    expect(last(".stop-run", "color")).toBe("var(--danger, #b42318)");
    expect(last(".stop-run::before", "inset")).toBe("calc((var(--stop-size) - var(--touch-target, 44px)) / 2)");
    expect(last(".calm-typing .stop-run", "--stop-size")).toBe("20px");
    expect(last(".ac-typing .stop-run", "--stop-size")).toBe("24px");
    // The quiet line's target keeps 1px off the toggle's text and takes its 44px to the free right and vertically.
    expect(last(".calm-typing .stop-run::before", "inset")).toBe("-12px -17px -12px -7px");
    // On a phone that 17px right side would end 5px off screen; the list keeps that 5px inside its width.
    const phone = atRule(raw, "@media (max-width: 760px)");
    expect(declarations(phone, ".vd-inl-list:has(> .calm-typing-wrap)").at(-1)?.[1]).toBe("5px");
    // At the narrow container the strip's stop uses its 4px gap to the left and the row's 8px right padding: 44px.
    const narrow = atRule(raw, "@container (max-width: 460px)");
    expect(
      declarations(narrow, ".active-work-strip__row.calm-work > .stop-run-wrap > .stop-run::before").at(-1)?.[1],
    ).toBe("-6px -8px -6px -4px");
  });
});
