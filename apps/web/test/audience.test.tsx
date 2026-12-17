import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Agent, OrgSummary } from "@dougbot/client";
import { canTalk, listsAgent } from "@dougbot/client/lib/audience";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedDm, seedState } from "./fake-api";
import { proceed, startAs } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

/*
 * Every agent answers the whole team (docs/adr/doug-0201-agents-answer-the-whole-team.md): no screen says, asks or
 * changes whom one answers. Only a person whose roles call no agent finds its conversation off.
 */

afterEach(() => cleanup());

const WHOM =
  /Quem pode falar|Atende outras pessoas|só responde a|só atende|só fala com|Deixar .* falar com|Pedir acesso/;
const go = async (path: string, state = seedState()) => {
  await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(8);
  return state;
};

describe("no screen narrows whom an agent answers", () => {
  for (const path of [
    `agents/${ADA_ID}`,
    `agents/${ADA_ID}?tab=overview`,
    `agents/${ADA_ID}?tab=settings`,
    // A link to the setting that left opens the page on its settings.
    `agents/${ADA_ID}?tab=settings&sec=audience`,
    "settings/right_hand",
    "settings/members",
    "settings/roles",
    "team",
  ])
    test(path, async () => {
      await go(path);
      expect(document.body.textContent).not.toMatch(WHOM);
    });

  test("Criar agente never asks it, and sends none", async () => {
    const state = await go("agents/new");
    await startAs("PM");
    await proceed(3);
    expect(document.body.textContent).not.toMatch(WHOM);
    await proceed(2);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Criar Theo" })));
    await settle(6);
    const sent = state.calls.find((c) => c.method === "agents.create")?.args[1];
    expect(sent).toBeTruthy();
    expect(sent).not.toHaveProperty("audience");
  });
});

describe("a person whose roles call no agent", () => {
  test("its conversation says so over a composer that is off, with no lock and no one to ask", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) ada.canTalk = false;
    seedDm(state, { type: "agent", id: ADA_ID });
    await go(`dm/agent/${ADA_ID}`, state);
    const box = screen().getByRole("combobox", { name: /Mensagem para Ada/ }) as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);
    expect(document.body.textContent).toContain("Você não pode chamar agentes neste canal");
    expect(document.body.textContent).not.toMatch(WHOM);
    const nav = screen().getByRole("navigation", { name: "Navegação do workspace" });
    expect(within(nav).queryByRole("link", { name: /^Ada/ })).toBeNull();
  });
});

describe("the server's flags", () => {
  const theo = (over: Partial<Agent>): Agent => ({
    id: "a",
    name: "Theo",
    handle: "theo",
    role: "",
    instructions: "",
    model: "m",
    ownerUserId: "u1",
    hasCredential: false,
    monthlyBudgetUsd: null,
    createdAt: "",
    ...over,
  });

  test("who can talk: everyone, unless the server says otherwise", () => {
    expect(canTalk(theo({}))).toBe(true);
    expect(canTalk(theo({ canTalk: false }))).toBe(false);
  });

  test("whose lists show it: anyone's while it answers them, they manage it or they edit it; never the key alone", () => {
    const member: OrgSummary = { id: ORG_ID, name: "Acme", role: "member", permissions: ["read", "talk_to_agents"] };
    const manager: OrgSummary = { ...member, permissions: ["read", "talk_to_agents", "manage_agents"] };
    const off = theo({ canTalk: false });
    expect(listsAgent(member, theo({}))).toBe(true);
    expect(listsAgent(member, off)).toBe(false);
    expect(listsAgent(manager, off)).toBe(false);
    expect(listsAgent(manager, { ...off, canManage: true })).toBe(true);
    // Named in its "Who can edit": listed though it doesn't answer them.
    expect(listsAgent(member, { ...off, canEdit: true })).toBe(true);
    // An older server says nothing: it answers everyone.
    expect(listsAgent(member, theo({ canTalk: undefined }))).toBe(true);
  });

  test("agent.unavailable: the notice shows for me and the 'pensando…' goes away", async () => {
    const { createStreamsStore } = await import("@/realtime/context");
    const store = createStreamsStore();
    store.expect("c1", "m1", ["a"]);
    expect(Object.keys(store.get().streams.runs)).toHaveLength(1);
    store.unavailable({
      type: "agent.unavailable",
      agentId: "a",
      channelId: "c1",
      threadId: null,
      messageId: "m1",
      text: "You can't call agents here.",
      code: "channel.agents_denied",
    });
    expect(Object.keys(store.get().streams.runs)).toHaveLength(0);
    expect(store.get().notices.c1?.map((n) => n.code)).toEqual(["channel.agents_denied"]);
  });
});
