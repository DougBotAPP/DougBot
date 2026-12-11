import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, ConversationSession } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, LODI_ID, ORG_ID, seedDm, seedState, withChatPrefs, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * A conversation's sessions as a browser's tabs (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10), in
 * the lab's header of a DM with the Doug and with any other agent: "+" opens a tab at the end and keeps the others, a
 * tab goes back to its conversation without moving, "×" closes one as a browser does, "⌄" opens a closed one again as a
 * tab, and the open tabs stay through a reload.
 */

beforeEach(() => localStorage.clear());
afterEach(() => cleanup());

const EPOCH = "1970-01-01T00:00:00.000Z";
let clock = Date.parse("2026-12-10T12:00:00.000Z");
const tick = () => {
  clock += 60_000;
  return new Date(clock).toISOString();
};

/** A sessions server as production's: "+" closes the current one, a reopening continues the one it reopens. */
function fakeSessions(seed: ConversationSession[]) {
  let sessions = structuredClone(seed);
  const calls = { start: 0, reopen: [] as (string | null)[], rename: [] as [string, string][] };
  const begin = (made: ConversationSession) => {
    sessions = [made, ...sessions.map((s) => (s.current ? { ...s, current: false, endedAt: made.startedAt } : s))];
    return { session: structuredClone(made) };
  };
  const api: NonNullable<ApiClient["sessions"]> = {
    list: async () => ({ sessions: structuredClone(sessions) }),
    start: async () => {
      calls.start++;
      return begin({
        id: crypto.randomUUID(),
        startedAt: tick(),
        endedAt: null,
        current: true,
        title: null,
        messages: 0,
        spans: [],
        heldRunIds: [],
        continuesId: null,
      });
    },
    messages: async () => ({ messages: [] }),
    rename: async (_org, _channel, sessionId, title) => {
      calls.rename.push([sessionId, title]);
      // The name goes to the whole chain the session belongs to.
      const rootOf = (id: string | null): string | null => {
        const s = sessions.find((x) => x.id === id);
        return s?.continuesId ? rootOf(s.continuesId) : id;
      };
      const root = rootOf(sessionId === "first" ? null : sessionId);
      const name = title.trim() || null;
      sessions = sessions.map((s) => (rootOf(s.id) === root ? { ...s, name } : s));
      return {
        session: structuredClone(sessions.find((s) => s.id === (sessionId === "first" ? null : sessionId)) ?? null),
      };
    },
    reopen: async (_org, _channel, sessionId) => {
      const id = sessionId === "first" ? null : sessionId;
      calls.reopen.push(id);
      const from = sessions.find((s) => s.id === id && !s.current);
      if (!from) throw new Error("Session not found");
      const startedAt = tick();
      const own = from.messages > 0 ? [{ from: id === null ? EPOCH : from.startedAt, until: startedAt }] : [];
      return begin({
        id: crypto.randomUUID(),
        startedAt,
        endedAt: null,
        current: true,
        title: from.title,
        name: from.name ?? null,
        messages: 0,
        spans: [...from.spans, ...own],
        heldRunIds: [],
        continuesId: id,
      });
    },
  };
  return { api, calls, sessions: () => sessions };
}

/** The first conversation ("Relatório da semana"), then a session about a campaign, current. */
function seedSessions(longTitles = false): ConversationSession[] {
  const first = "2026-12-09T10:00:00.000Z";
  const second = "2026-12-09T11:00:00.000Z";
  return [
    {
      id: "s-campaign",
      startedAt: second,
      endedAt: null,
      current: true,
      title: longTitles
        ? "Uma campanha de Natal com um nome enorme que nunca termina e ocupa toda a largura do cabeçalho inteiro"
        : "Campanha de Natal",
      messages: 2,
      spans: [],
      heldRunIds: [],
      continuesId: null,
    },
    {
      id: null,
      startedAt: first,
      endedAt: second,
      current: false,
      title: "Relatório da semana",
      messages: 3,
      spans: [],
      heldRunIds: [],
      continuesId: null,
    },
  ];
}

const AGENTS = [
  { label: "the Doug", id: LODI_ID, name: "Doug" },
  { label: "another agent", id: ADA_ID, name: "Ada" },
] as const;

async function open(agentId: string, seed = seedSessions()) {
  const state = seedState();
  withChatPrefs(state, { advanced: false });
  if (agentId === LODI_ID) withRightHand(state);
  seedDm(state, { type: "agent", id: agentId });
  const api = createFakeApi(state);
  const server = fakeSessions(seed);
  api.sessions = server.api;
  const view = await renderApp(`/org/${ORG_ID}/dm/agent/${agentId}`, { api });
  await settle(10);
  return { api, server, state, view };
}

const strip = () => document.querySelector('.lab-head [role="tablist"]') as HTMLElement;
const tabs = () => within(strip()).getAllByRole("tab") as HTMLButtonElement[];
const names = () => tabs().map((t) => t.textContent?.trim());
const active = () =>
  tabs()
    .find((t) => t.getAttribute("aria-selected") === "true")
    ?.textContent?.trim();
const press = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(10);
};
const plus = (name: string) =>
  within(document.querySelector(".lab-head") as HTMLElement).getByRole("button", {
    name: `Nova sessão com ${name}`,
  }) as HTMLButtonElement;
const closeOf = (tab: HTMLElement) =>
  tab.parentElement?.querySelector(".lab-sessions__close") as HTMLButtonElement | null;

for (const agent of AGENTS) {
  describe(`session tabs with ${agent.label}`, () => {
    test("'+' opens a tab at the end and keeps the other; going back keeps the order, no duplicate", async () => {
      const { server } = await open(agent.id);
      expect(names()).toEqual(["Campanha de Natal"]);
      await press(plus(agent.name));
      expect(server.calls.start).toBe(1);
      expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);
      expect(active()).toBe("Nova sessão");
      // The composer takes the typing at once.
      expect(document.activeElement?.tagName).toBe("TEXTAREA");
      // "+" waits while the new tab is empty.
      expect(plus(agent.name).disabled).toBe(true);

      // Peek at the first tab: it comes forward in its place and the empty new tab stays.
      await press(tabs()[0] as HTMLElement);
      expect(server.calls.reopen).toEqual(["s-campaign"]);
      expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);
      expect(active()).toBe("Campanha de Natal");

      // Back and forth again: still two tabs, in the same order.
      for (let i = 0; i < 3; i++) {
        await press(tabs()[1] as HTMLElement);
        expect(active()).toBe("Nova sessão");
        await press(tabs()[0] as HTMLElement);
        expect(active()).toBe("Campanha de Natal");
      }
      expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);
    });

    test("'×' on a tab not in front closes it without asking the server; on the tab in front, its neighbour comes", async () => {
      const { server } = await open(agent.id);
      await press(plus(agent.name));
      await press(tabs()[0] as HTMLElement);
      const before = server.calls.reopen.length;
      // The empty tab not in front: gone, nothing asked.
      await press(closeOf(tabs()[1] as HTMLElement) as HTMLElement);
      expect(server.calls.reopen.length).toBe(before);
      expect(names()).toEqual(["Campanha de Natal"]);

      // Two tabs again, then the one in front closed: the one to its left comes forward.
      await press(plus(agent.name));
      expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);
      await press(closeOf(tabs()[1] as HTMLElement) as HTMLElement);
      expect(names()).toEqual(["Campanha de Natal"]);
      expect(active()).toBe("Campanha de Natal");
    });

    test("'⌄' opens a closed conversation again as a tab, and the tabs stay through a reload", async () => {
      const { api } = await open(agent.id);
      const menu = within(document.querySelector(".lab-head") as HTMLElement).getByRole("button", {
        name: "Outras sessões",
      });
      await act(async () => fireEvent.pointerDown(menu, { button: 0, ctrlKey: false }));
      await settle(6);
      const item = await screen().findByRole("menuitem", { name: /Relatório da semana/ });
      await press(item);
      expect(names()).toEqual(["Campanha de Natal", "Relatório da semana"]);
      expect(active()).toBe("Relatório da semana");
      // Nothing closed is left to list.
      expect(
        within(document.querySelector(".lab-head") as HTMLElement).queryByRole("button", { name: "Outras sessões" }),
      ).toBeNull();

      // Away and back: the same tabs, in the same order.
      cleanup();
      await renderApp(`/org/${ORG_ID}/dm/agent/${agent.id}`, { api });
      await settle(10);
      expect(names()).toEqual(["Campanha de Natal", "Relatório da semana"]);
      expect(active()).toBe("Relatório da semana");
    });

    test("keys move along the tabs; a middle click closes one", async () => {
      await open(agent.id);
      await press(plus(agent.name));
      await press(tabs()[0] as HTMLElement);
      const [first, second] = tabs();
      expect(first?.tabIndex).toBe(0);
      expect(second?.tabIndex).toBe(-1);
      first?.focus();
      await act(async () => fireEvent.keyDown(first as HTMLElement, { key: "ArrowRight" }));
      expect(document.activeElement).toBe(second as HTMLElement);
      await act(async () => fireEvent.keyDown(second as HTMLElement, { key: "ArrowRight" }));
      expect(document.activeElement).toBe(first as HTMLElement);
      await act(async () => fireEvent.keyDown(first as HTMLElement, { key: "End" }));
      expect(document.activeElement).toBe(second as HTMLElement);
      await act(async () => fireEvent.keyDown(second as HTMLElement, { key: "Home" }));
      expect(document.activeElement).toBe(first as HTMLElement);

      await act(async () => fireEvent(second as HTMLElement, new MouseEvent("auxclick", { bubbles: true, button: 1 })));
      await settle(6);
      expect(names()).toEqual(["Campanha de Natal"]);
    });
  });
}

describe("a lone empty tab", () => {
  test("its '×' goes back to the latest closed conversation, a lone tab with words has none", async () => {
    const { server } = await open(ADA_ID);
    // A lone tab with something in it has nowhere to close to.
    expect(closeOf(tabs()[0] as HTMLElement)).toBeNull();
    await press(plus("Ada"));
    await press(closeOf(tabs()[0] as HTMLElement) as HTMLElement);
    expect(names()).toEqual(["Nova sessão"]);
    await press(closeOf(tabs()[0] as HTMLElement) as HTMLElement);
    expect(server.calls.reopen.at(-1)).toBe("s-campaign");
    expect(names()).toEqual(["Campanha de Natal"]);
    expect(active()).toBe("Campanha de Natal");
  });
});

describe("worst case", () => {
  test("long titles and many tabs stay in one scrolling strip, each title whole in its label", async () => {
    await open(ADA_ID, seedSessions(true));
    for (let i = 0; i < 4; i++) {
      await press(plus("Ada"));
      await press(tabs()[0] as HTMLElement);
    }
    // Each "+" opened one tab; going back to the first never doubled it.
    expect(tabs()).toHaveLength(5);
    expect(new Set(names()).size).toBeLessThanOrEqual(5);
    const long = tabs()[0] as HTMLButtonElement;
    expect(long.getAttribute("title")).toContain("ocupa toda a largura");
    expect(long.querySelector(".lab-sessions__title")).toBeTruthy();
    // Every tab can be closed, and no button sits inside another.
    for (const tab of tabs()) {
      expect(closeOf(tab)).toBeTruthy();
      expect(tab.querySelector("button")).toBeNull();
    }
  });
});

describe("renaming a tab", () => {
  test("a right click on a tab renames it in place: Enter keeps the name, for that tab only, through going back", async () => {
    const { server } = await open(ADA_ID);
    await press(plus("Ada"));
    await press(tabs()[0] as HTMLElement);
    expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);

    await act(async () => fireEvent.contextMenu(tabs()[0] as HTMLElement, { clientX: 40, clientY: 20 }));
    await settle(4);
    await press(await screen().findByRole("menuitem", { name: "Renomear aba" }));
    const field = screen().getByRole("textbox", { name: "Nome da aba" }) as HTMLInputElement;
    // It opens with the tab's name, ready to be typed over.
    expect(field.value).toBe("Campanha de Natal");
    expect(document.activeElement).toBe(field);
    await act(async () => fireEvent.change(field, { target: { value: "Natal 2026" } }));
    await act(async () => fireEvent.keyDown(field, { key: "Enter" }));
    await settle(10);
    // Asked once, by the tab's newest session (the server names the tab it belongs to).
    expect(server.calls.rename.map(([, title]) => title)).toEqual(["Natal 2026"]);
    expect(names()).toEqual(["Natal 2026", "Nova sessão"]);

    // Away and back: the name stays on its tab.
    await press(tabs()[1] as HTMLElement);
    await press(tabs()[0] as HTMLElement);
    expect(names()).toEqual(["Natal 2026", "Nova sessão"]);
    expect(active()).toBe("Natal 2026");
  });

  test("F2 renames from the keys, Esc leaves it as it was, and the empty new tab takes a name too", async () => {
    const { server } = await open(ADA_ID);
    const first = tabs()[0] as HTMLElement;
    await act(async () => fireEvent.keyDown(first, { key: "F2" }));
    const field = screen().getByRole("textbox", { name: "Nome da aba" }) as HTMLInputElement;
    await act(async () => fireEvent.change(field, { target: { value: "Outra coisa" } }));
    await act(async () => fireEvent.keyDown(field, { key: "Escape" }));
    await settle(4);
    expect(server.calls.rename).toEqual([]);
    expect(names()).toEqual(["Campanha de Natal"]);

    await press(plus("Ada"));
    await act(async () => fireEvent.doubleClick(tabs()[1] as HTMLElement));
    const blank = screen().getByRole("textbox", { name: "Nome da aba" }) as HTMLInputElement;
    expect(blank.value).toBe("");
    await act(async () => fireEvent.change(blank, { target: { value: "Orçamento" } }));
    await act(async () => fireEvent.blur(blank));
    await settle(10);
    expect(names()).toEqual(["Campanha de Natal", "Orçamento"]);
  });
});
