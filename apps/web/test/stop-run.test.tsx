import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { LiveRun } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import type { TFunction } from "i18next";
import { HOVER_OPEN_MS } from "@/components/ProfileCard";
import { runContext } from "@/components/StopRun";
import { createI18n } from "@/i18n";
import { requestAgentPanel } from "@/lib/agent-panel-ask";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedLegacyState, type seedState } from "./fake-api";
import { headerSearchBox, renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const ids = { threadId: null, runId: "r-live", agentId: ADA_ID };

const open = async (configure?: (s: ReturnType<typeof seedState>) => void) => {
  const state = seedLegacyState();
  configure?.(state);
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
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
    expect(within(line()).queryByRole("button", { name: "Parar" })).toBeNull();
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

  test("typing while it works: ↵ uses the default and ⌘↵ / Ctrl↵ stops and sends", async () => {
    const { state, ev } = await open();
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(2);
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    await act(async () => fireEvent.change(box, { target: { value: "olha o refresh" } }));
    expect(screen().getByRole("button", { name: "Adicionar agora" })).toBeTruthy();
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

  test("the workspace queues by default and a menu choice sends only that draft during the task", async () => {
    const { state, ev } = await open((s) => {
      s.busyMessageMode = "queue";
    });
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(2);
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    await act(async () => fireEvent.change(box, { target: { value: "inclui setembro" } }));
    expect(screen().getByRole("button", { name: "Enviar depois" })).toBeTruthy();
    const options = screen().getByRole("button", { name: "Opções de envio" });
    await act(async () => fireEvent.keyDown(options, { key: "ArrowDown" }));
    await act(async () => fireEvent.click(screen().getByRole("menuitem", { name: /Adicionar agora/ })));
    await settle(3);
    const posts = () => state.calls.filter((c) => c.method === "chat.post").map((c) => c.args[2] as { steer?: string });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ body: "inclui setembro", steer: "steer" });
    await act(async () => fireEvent.change(box, { target: { value: "abre outro relatório" } }));
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Enviar depois" })));
    await settle(3);
    expect(posts()).toHaveLength(2);
    expect(posts()[1]?.steer).toBeUndefined();
  });

  test("the channel follows the mentioned agent's own delivery mode and drops the menu when its work ends", async () => {
    const { ev } = await open((s) => {
      const ada = s.agents.find((a) => a.id === ADA_ID);
      if (ada) ada.busyMessageMode = "queue";
    });
    const atlas = { ...ids, agentId: ATLAS_ID, runId: "r-atlas" };
    await ev({ type: "agent.run", ...ids, status: "running" });
    await ev({ type: "agent.run", ...atlas, status: "running" });
    await settle(2);
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    const draft = (value: string) => act(async () => fireEvent.change(box, { target: { value } }));
    await draft("@ada inclui setembro");
    expect(screen().getByRole("button", { name: "Enviar depois" })).toBeTruthy();
    await draft("@atlas inclui setembro");
    expect(screen().getByRole("button", { name: "Adicionar agora" })).toBeTruthy();
    await ev({ type: "agent.run", ...atlas, status: "done" });
    await settle(2);
    expect(screen().queryByRole("button", { name: "Opções de envio" })).toBeNull();
    expect((box as HTMLTextAreaElement).value).toBe("@atlas inclui setembro");
  });

  test("a member without stop access can send, but cannot interrupt with ⌘↵ / Ctrl↵", async () => {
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
    expect(posts).toHaveLength(1);
    expect(posts[0]?.steer).toBeUndefined();
    await esc();
    await settle(2);
    expect(cancels(state)).toHaveLength(0);
  });

  test("a channel allowing posts but blocking calls to agents keeps the ordinary send", async () => {
    const { state, ev } = await open((s) => {
      const channel = s.channels.find((c) => c.id === ENG_ID);
      if (channel) channel.can = { post: true, callAgents: false, manage: false };
    });
    await ev({ type: "agent.run", ...ids, status: "running" });
    await settle(2);
    const box = screen().getByRole("combobox", { name: /Mensagem para/ });
    await act(async () => fireEvent.change(box, { target: { value: "bom dia" } }));
    expect(screen().queryByRole("button", { name: "Opções de envio" })).toBeNull();
    await act(async () => fireEvent.keyDown(box, { key: "Enter", ctrlKey: true }));
    await settle(3);
    const posts = state.calls.filter((c) => c.method === "chat.post").map((c) => c.args[2] as { steer?: string });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.steer).toBeUndefined();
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
