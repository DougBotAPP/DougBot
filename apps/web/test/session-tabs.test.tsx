import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, ConversationSession, Message, WorkView } from "@dougbot/client";
import { exhaust } from "@dougbot/ui/testing/property";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { storeSessionTabs } from "@/lib/session-tabs-store";
import {
  ADA_ID,
  createFakeApi,
  type FakeState,
  LODI_ID,
  ORG_ID,
  seedDm,
  seedState,
  withChatPrefs,
  withRightHand,
} from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * A conversation's sessions as a browser's tabs (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10), in
 * the lab's header of a DM with the Doug and with any other agent: "+" opens a tab at the end and keeps the others, a
 * tab goes back to its conversation without moving, "×" closes one as a browser does, "⌄" opens a closed one again as a
 * tab, and the open tabs stay through a reload.
 */

const device = domWindow().happyDOM.settings.device;
let motion = device.prefersReducedMotion;
beforeEach(() => {
  motion = device.prefersReducedMotion;
  localStorage.clear();
});
afterEach(() => {
  device.prefersReducedMotion = motion;
  cleanup();
});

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
  // A slow server: reopenings wait until it is let go.
  let gate: Promise<void> | null = null;
  const hold = () => {
    let release = () => {};
    gate = new Promise<void>((resolve) => {
      release = () => {
        gate = null;
        resolve();
      };
    });
    return release;
  };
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
      if (gate) await gate;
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
  return { api, calls, hold, sessions: () => sessions };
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

async function open(agentId: string, seed = seedSessions(), prepare?: (state: FakeState, channelId: string) => void) {
  const state = seedState();
  withChatPrefs(state, { advanced: false });
  if (agentId === LODI_ID) withRightHand(state);
  const channelId = seedDm(state, { type: "agent", id: agentId });
  prepare?.(state, channelId);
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

describe("a long work at it in a DM with tabs", () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  const work = (channelId: string): WorkView => ({
    id: "w-up",
    agentId: ADA_ID,
    channelId,
    title: "Subir a versão empilhada",
    status: "live",
    state: "working",
    how: "auto",
    anchorMessageId: "anchor",
    threadId: null,
    homeThreadId: null,
    runId: "r-up",
    requestedByUserId: null,
    startedAt: minutesAgo(6),
    finishedAt: null,
    nextUpdateAt: null,
    estimateAt: null,
    lastUpdate: null,
    question: null,
    plan: [],
    issue: { id: "i97", number: 97 },
    resultMessageId: null,
    queuePosition: null,
    pausedUntil: null,
    canceledByUserId: null,
    errorCode: null,
  });
  const prepare = (wroteSince: boolean) => (state: FakeState, channelId: string) => {
    // Calm chat, the default (ADR doug-0046 addendum 2026-12-04).
    const org = state.me?.organizations[0];
    if (org) org.showActivity = false;
    const me = state.me?.user.id ?? "";
    const msg = (id: string, ago: number, over: Partial<Message>): Message =>
      ({
        id,
        channelId,
        threadId: null,
        author: { type: "person", id: me },
        body: "",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: minutesAgo(ago),
        ...over,
      }) as Message;
    state.messages.push(
      msg("ask", 8, { body: "pode subir a empilhada nova versão" }),
      msg("anchor", 6, {
        author: { type: "agent", id: ADA_ID },
        agentRunId: "r-up",
        body: "Trabalhando nisso. Te aviso aqui quando terminar.",
        meta: { bodyCode: "work_auto_moved", bodyParams: { minutes: "10" }, longWork: { id: "w-up", auto: true } },
        longWork: work(channelId),
      }),
    );
    if (wroteSince) state.messages.push(msg("again", 1, { body: "e faz também a legenda do outro vídeo" }));
  };

  test("a status reply times only its own turn, alongside the background clock", async () => {
    await open(ADA_ID, seedSessions(), (seed, channelId) => {
      prepare(true)(seed, channelId);
      const last = seed.messages.at(-1) as Message;
      last.body = "Já terminou?";
      seed.messages.push({
        ...last,
        id: "status",
        createdAt: minutesAgo(0),
        author: { type: "agent", id: ADA_ID },
        agentRunId: "r-status",
        body: "Trabalhando em segundo plano.",
        meta: { workStatusMs: 375 },
      });
    });
    expect(document.querySelector(".work-reply-time")?.textContent).toBe("Respondeu · < 1 s");
    expect(document.querySelector(".calm-work__clock")?.textContent).toContain("6 min");
  });

  test("a silent anchor gets a single strip, not a typing indicator", async () => {
    await open(ADA_ID, seedSessions(), prepare(false));
    expect(document.querySelector('[data-message-id="anchor"]')).toBeNull();
    expect(document.querySelector(".calm-typing")).toBeNull();
    expect(
      screen().getByRole("button", { name: "Ver passos: Subir a versão empilhada · Em segundo plano · 6 min" }),
    ).toBeTruthy();
  });

  test("a silent work with no title, plan or issue still names the background clock", async () => {
    await open(ADA_ID, seedSessions(), (seed, channelId) => {
      prepare(true)(seed, channelId);
      const task = seed.messages.find((message) => message.id === "anchor")?.longWork;
      if (!task) throw new Error("missing task");
      task.title = "";
      task.issue = null;
    });
    expect(screen().getByRole("button", { name: "Ver passos: Trabalhando em segundo plano · 6 min" })).toBeTruthy();
    expect(document.querySelector(".calm-typing")).toBeNull();
  });

  test("no false queue promise after a new ask, the normal plus still creates a tab", async () => {
    const { server } = await open(ADA_ID, seedSessions(), prepare(true));
    expect(document.body.textContent).not.toContain("Fica para depois desta");
    const previous = clock;
    clock = Date.now();
    await press(plus("Ada"));
    clock = previous;
    expect(server.calls.start).toBe(1);
    expect(tabs()).toHaveLength(2);
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".calm-work")).toBeNull();
  });

  test("two runs of the same agent: the foreground keeps its own activity, the strip stops only its run", async () => {
    const { state, view } = await open(ADA_ID, seedSessions(), (seed, channelId) => {
      prepare(true)(seed, channelId);
      const anchor = seed.messages.find((message) => message.id === "anchor");
      if (anchor?.longWork) anchor.longWork.requestedByUserId = seed.me?.user.id ?? null;
    });
    const socket = view.sockets.last();
    const channelId = state.messages.find((message) => message.id === "anchor")?.channelId as string;
    await act(async () => socket.open());
    await settle(4);
    for (const runId of ["r-up", "r-new"]) {
      await act(async () =>
        socket.push({
          type: "event",
          channelId,
          event: {
            type: "agent.run",
            runId,
            agentId: ADA_ID,
            channelId,
            status: "running",
            threadId: null,
            startedAt: minutesAgo(runId === "r-up" ? 6 : 0),
          },
        }),
      );
    }
    await settle(10);
    const live = document.querySelector(".calm-typing") as HTMLElement;
    expect(live.textContent).not.toContain("6 min");
    expect(live.querySelector(".calm-typing__phrase")).toBeTruthy();
    // The composer shows the Stop for r-new, so the calm line does not duplicate it; the strip keeps the other run.
    expect(live.querySelectorAll("button.stop-run")).toHaveLength(0);
    await press(screen().getByRole("button", { name: "Parar trabalho: Subir a versão empilhada" }));
    expect(state.calls.filter((call) => call.method === "agents.cancelRun").map((call) => call.args[1])).toEqual([
      "r-up",
    ]);
    await press(document.querySelector(".ac-composer__stop") as HTMLElement);
    expect(state.calls.filter((call) => call.method === "agents.cancelRun").map((call) => call.args[1])).toEqual([
      "r-up",
      "r-new",
    ]);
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

  test("a tab renamed while its switch is still on its way names that tab on the server", async () => {
    const { server } = await open(ADA_ID);
    await press(plus("Ada"));
    const release = server.hold();
    await press(tabs()[0] as HTMLElement);
    expect(active()).toBe("Campanha de Natal");
    await act(async () => fireEvent.keyDown(tabs()[0] as HTMLElement, { key: "F2" }));
    const field = screen().getByRole("textbox", { name: "Nome da aba" }) as HTMLInputElement;
    await act(async () => fireEvent.change(field, { target: { value: "Natal 2026" } }));
    await act(async () => fireEvent.keyDown(field, { key: "Enter" }));
    await settle(10);
    // Named by the session the tab reopens, never by the id the app gave it while it waited.
    expect(server.calls.rename).toEqual([["s-campaign", "Natal 2026"]]);
    expect(names()).toEqual(["Natal 2026", "Nova sessão"]);
    await act(async () => release());
    await settle(10);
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

/**
 * A DM with Ada whose first conversation ("Relatório da semana", 10:00–11:00) and campaign (from 11:00) have a dozen
 * messages each, and a list that measures: 3000px tall in a 500px window, glides recorded.
 */
async function openLong(lastReadAt?: string) {
  device.prefersReducedMotion = "no-preference";
  const state = seedState();
  withChatPrefs(state, { advanced: false });
  const dmId = seedDm(state, { type: "agent", id: ADA_ID });
  const dm = state.dms.find((d) => d.channelId === dmId);
  if (dm && lastReadAt) Object.assign(dm, { lastReadAt });
  for (const m of state.messages) if (m.channelId === dmId) m.createdAt = "2026-12-09T11:10:00.000Z";
  const say = (id: string, i: number, body: string, at: string) =>
    state.messages.push({
      id,
      channelId: dmId,
      threadId: null,
      author: i % 2 ? { type: "agent", id: ADA_ID } : { type: "person", id: state.me?.user.id ?? "" },
      body,
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: new Date(Date.parse(at) + i * 60_000).toISOString(),
    });
  for (let i = 0; i < 12; i++) {
    say(`report-${i}`, i, `Mensagem ${i} do relatório`, "2026-12-09T10:20:00.000Z");
    say(`campaign-${i}`, i, `Mensagem ${i} da campanha`, "2026-12-09T11:20:00.000Z");
  }
  const api = createFakeApi(state);
  api.sessions = fakeSessions(seedSessions()).api;
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(10);
  const log = screen().getByRole("region", { name: "Mensagens" });
  const box = { height: 3000 };
  Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => box.height });
  Object.defineProperty(log, "clientHeight", { configurable: true, value: 500 });
  const glides: (ScrollBehavior | undefined)[] = [];
  log.scrollTo = ((opts: ScrollToOptions) => {
    glides.push(opts.behavior);
    log.scrollTop = opts.top ?? 0;
  }) as typeof log.scrollTo;
  // Long after the conversation opened: rows that arrive now would glide.
  await act(() => new Promise((r) => setTimeout(r, 1600)));
  return { log, box, glides };
}

describe("going to another tab", () => {
  test("997e782a5c switching sessions always lands at the end without a glide across different window heights", async () => {
    const { log, box, glides } = await openLong();
    await press(plus("Ada"));
    expect(active()).toBe("Nova sessão");
    // The new tab is empty: the list swapped to nothing, as a browser leaves its scroll at the top.
    box.height = 500;
    log.scrollTop = 0;
    await act(() => new Promise((r) => setTimeout(r, 1600)));

    box.height = 3000;
    await press(tabs()[0] as HTMLElement);
    expect(active()).toBe("Campanha de Natal");
    expect(document.body.textContent).toContain("Mensagem 11 da campanha");
    // Seen up to its end when it was left: nothing new, no "Novas".
    expect(document.querySelector(".channel__unread")).toBeNull();
    expect(glides.filter((g) => g === "smooth")).toEqual([]);
    expect(log.scrollTop).toBe(3000);
    for (const height of [501, 1200, 8100]) {
      const other = tabs()[1];
      if (!other) throw Error("missing second tab");
      await press(other);
      box.height = height;
      log.scrollTop = 0;
      await press(tabs()[0] as HTMLElement);
      expect(active()).toBe("Campanha de Natal");
      expect(log.scrollTop).toBe(height);
      expect(glides).not.toContain("smooth");
      expect(document.querySelector(".channel__unread")).toBeNull();
    }
  }, 15000);

  exhaust([0, 2, 4, 8], (read) => {
    test(`opening another session lands at the first unread agent reply after minute ${read}`, async () => {
      const since = new Date(Date.parse("2026-12-09T10:20:30.000Z") + read * 60000).toISOString();
      const { glides } = await openLong(since);
      const menu = within(document.querySelector(".lab-head") as HTMLElement).getByRole("button", {
        name: "Outras sessões",
      });
      await act(async () => fireEvent.pointerDown(menu, { button: 0, ctrlKey: false }));
      await settle(6);
      await press(await screen().findByRole("menuitem", { name: /Relatório da semana/ }));
      expect(active()).toBe("Relatório da semana");
      const line = document.querySelector(".channel__unread");
      expect(line).not.toBeNull();
      // The line goes before the first message after the read mark that isn't the person's own.
      const after = line?.nextElementSibling;
      expect(after?.textContent).toContain(`Mensagem ${read + 1} do relatório`);
      expect(glides.filter((g) => g === "smooth")).toEqual([]);
    });
  });
});

describe("switching tabs at the speed of a click (addendum 2026-12-11)", () => {
  test("the tab gone to is in front before the server answers, and its answer moves nothing", async () => {
    const { server } = await open(LODI_ID);
    await press(plus("Doug"));
    expect(active()).toBe("Nova sessão");
    const release = server.hold();
    await press(tabs()[0] as HTMLElement);
    // Still on its way to the server, already in front.
    expect(server.calls.reopen).toEqual(["s-campaign"]);
    expect(active()).toBe("Campanha de Natal");
    expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);
    await act(async () => release());
    await settle(10);
    expect(active()).toBe("Campanha de Natal");
    expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);
    expect(server.sessions()[0]?.continuesId).toBe("s-campaign");
  });

  test("clicks through tabs while the server is slow: each shows at once, and only the last one is asked for", async () => {
    const { server } = await open(LODI_ID);
    await press(plus("Doug"));
    const fresh = server.sessions()[0]?.id;
    const release = server.hold();
    await press(tabs()[0] as HTMLElement);
    expect(active()).toBe("Campanha de Natal");
    await press(tabs()[1] as HTMLElement);
    expect(active()).toBe("Nova sessão");
    await press(tabs()[0] as HTMLElement);
    expect(active()).toBe("Campanha de Natal");
    await press(tabs()[1] as HTMLElement);
    expect(active()).toBe("Nova sessão");
    await act(async () => release());
    await settle(10);
    // The first click was on its way; the two between were passed by the last one, which goes back to the new tab.
    expect(server.calls.reopen).toEqual(["s-campaign", fresh ?? ""]);
    expect(active()).toBe("Nova sessão");
    expect(names()).toEqual(["Campanha de Natal", "Nova sessão"]);
  });
});

describe("competing continuations of the first session", () => {
  test("both continuations remain accessible and switching preserves each branch's head", async () => {
    const t = (m: number) => new Date(Date.UTC(2026, 11, 9, 10, m)).toISOString();
    const branched: ConversationSession[] = [
      // Continuation B: reopened directly from `first` (1 interval, without A's request), currently active.
      {
        id: "b1",
        startedAt: t(50),
        endedAt: null,
        current: true,
        title: "Conversa inicial",
        messages: 0,
        spans: [{ from: EPOCH, until: t(10) }],
        heldRunIds: [],
        continuesId: null,
      },
      // Continuation A: 4 intervals including the identifiable request, inactive.
      {
        id: "a4",
        startedAt: t(40),
        endedAt: t(50),
        current: false,
        title: "Pedido da continuação A",
        messages: 1,
        spans: [
          { from: EPOCH, until: t(10) },
          { from: t(15), until: t(20) },
          { from: t(25), until: t(30) },
          { from: t(35), until: t(38) },
        ],
        heldRunIds: [],
        continuesId: "a3",
      },
      {
        id: "a3",
        startedAt: t(35),
        endedAt: t(38),
        current: false,
        title: "Pedido da continuação A",
        messages: 1,
        spans: [
          { from: EPOCH, until: t(10) },
          { from: t(15), until: t(20) },
          { from: t(25), until: t(30) },
        ],
        heldRunIds: [],
        continuesId: "a2",
      },
      {
        id: "a2",
        startedAt: t(25),
        endedAt: t(30),
        current: false,
        title: "Pedido da continuação A",
        messages: 1,
        spans: [
          { from: EPOCH, until: t(10) },
          { from: t(15), until: t(20) },
        ],
        heldRunIds: [],
        continuesId: "a1",
      },
      {
        id: "a1",
        startedAt: t(15),
        endedAt: t(20),
        current: false,
        title: "Pedido da continuação A",
        messages: 1,
        spans: [{ from: EPOCH, until: t(10) }],
        heldRunIds: [],
        continuesId: null,
      },
      {
        id: "other",
        startedAt: t(10),
        endedAt: t(15),
        current: false,
        title: "Outra aba",
        messages: 1,
        spans: [],
        heldRunIds: [],
        continuesId: null,
      },
      {
        id: null,
        startedAt: t(0),
        endedAt: t(10),
        current: false,
        title: "Conversa inicial",
        messages: 3,
        spans: [],
        heldRunIds: [],
        continuesId: null,
      },
    ];
    const { server } = await open(ADA_ID, branched);
    // Continuation B is active as its own tab; Continuation A is accessible in "Outras sessões".
    expect(names()).toEqual(["Conversa inicial"]);
    expect(active()).toBe("Conversa inicial");

    const menu = within(document.querySelector(".lab-head") as HTMLElement).getByRole("button", {
      name: "Outras sessões",
    });
    await act(async () => fireEvent.pointerDown(menu, { button: 0, ctrlKey: false }));
    await settle(6);
    const itemA = await screen().findByRole("menuitem", { name: /Pedido da continuação A/ });
    await press(itemA);
    // Opening Continuation A reopens `a4` (never `b1` or `first`) and shows both branches side by side.
    expect(server.calls.reopen).toEqual(["a4"]);
    expect(names()).toEqual(["Conversa inicial", "Pedido da continuação A"]);
    expect(active()).toBe("Pedido da continuação A");

    // Switching back to Continuation B reopens `b1` while keeping Continuation A open and intact.
    await press(tabs()[0] as HTMLElement);
    expect(server.calls.reopen).toEqual(["a4", "b1"]);
    expect(names()).toEqual(["Conversa inicial", "Pedido da continuação A"]);
    expect(active()).toBe("Conversa inicial");
  });
});

/** Six distinct sessions with messages so all can stay open at once and overflow a narrow strip. */
function seedManySessions(): ConversationSession[] {
  const base = Date.parse("2026-12-09T09:00:00.000Z");
  const titles = ["Planejamento", "Design", "Campanha", "Financeiro", "Suporte", "Lançamento"];
  return titles
    .map((title, idx) => ({
      id: idx === 0 ? null : `s-${idx}`,
      startedAt: new Date(base + idx * 3_600_000).toISOString(),
      endedAt: idx === titles.length - 1 ? null : new Date(base + (idx + 1) * 3_600_000).toISOString(),
      current: idx === titles.length - 1,
      title,
      messages: 2,
      spans: [],
      heldRunIds: [],
      continuesId: null,
    }))
    .reverse();
}

/** Gives the strip real horizontal layout geometry so overflow, drag, wheel and auto-centering can be exercised. */
function mockStripGeometry(el: HTMLElement, initialWidth: number, tabWidth = 120, gap = 4) {
  const box = { clientWidth: initialWidth };
  const scrollCalls: ScrollToOptions[] = [];
  const totalWidth = () => {
    const count = el.querySelectorAll(".lab-sessions__tab").length;
    return count === 0 ? 0 : count * tabWidth + (count - 1) * gap;
  };
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => box.clientWidth });
  Object.defineProperty(el, "scrollWidth", { configurable: true, get: totalWidth });
  el.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
    const opts: ScrollToOptions = typeof arg === "number" ? { left: arg, top: y } : arg;
    scrollCalls.push(opts);
    if (typeof opts.left === "number") el.scrollLeft = opts.left;
  }) as typeof el.scrollTo;
  const rect = (left: number, width: number): DOMRect =>
    ({
      left,
      right: left + width,
      width,
      top: 0,
      bottom: 40,
      height: 40,
      x: left,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  el.getBoundingClientRect = () => rect(0, box.clientWidth);
  const attachTabRects = () => {
    const pills = [...el.querySelectorAll<HTMLElement>(".lab-sessions__tab")];
    pills.forEach((pill, i) => {
      pill.getBoundingClientRect = () => rect(i * (tabWidth + gap) - el.scrollLeft, tabWidth);
    });
  };
  attachTabRects();
  return {
    box,
    scrollCalls,
    attachTabRects,
    resizeTo: async (nextWidth: number) => {
      box.clientWidth = nextWidth;
      attachTabRects();
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      await settle(4);
    },
  };
}

describe("overflow navigation in narrow windows", () => {
  async function openOverflowing(withClosed = false) {
    device.prefersReducedMotion = "no-preference";
    const seed = seedManySessions();
    const { server, state, view } = await open(ADA_ID, seed, (fakeState, channelId) => {
      const openRoots = withClosed ? ["s-1", "s-2", "s-3", "s-4", "s-5"] : ["first", "s-1", "s-2", "s-3", "s-4", "s-5"];
      const userId = fakeState.me?.user.id ?? "";
      storeSessionTabs(userId, ORG_ID, channelId, openRoots);
    });
    const el = strip();
    const geo = mockStripGeometry(el, 800);
    await geo.resizeTo(240);
    return { el, geo, server, state, view };
  }

  test("scroll arrows appear when tabs overflow and step to reach the first and last tab", async () => {
    const { el, geo } = await openOverflowing();
    const head = document.querySelector(".lab-head") as HTMLElement;
    const prev = within(head).getByRole("button", { name: "Abas anteriores" }) as HTMLButtonElement;
    const next = within(head).getByRole("button", { name: "Próximas abas" }) as HTMLButtonElement;

    // Active tab is the last one ("Lançamento"), so narrowing kept it in view at the right end.
    expect(active()).toBe("Lançamento");
    expect(el.scrollLeft).toBeGreaterThan(0);
    expect(prev.disabled).toBe(false);
    expect(next.disabled).toBe(true);

    // Step left all the way to the first tab.
    while (!prev.hasAttribute("disabled")) await press(prev);
    expect(el.scrollLeft).toBe(0);
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(el.hasAttribute("data-more-start")).toBe(false);
    expect(el.hasAttribute("data-more-end")).toBe(true);

    // Step right all the way back to the last tab.
    while (!next.hasAttribute("disabled")) await press(next);
    expect(el.scrollLeft).toBe(el.scrollWidth - el.clientWidth);
    expect(next.disabled).toBe(true);
    expect(prev.disabled).toBe(false);

    // Widening so every tab fits hides both scroll arrows.
    await geo.resizeTo(900);
    expect(within(head).queryByRole("button", { name: "Abas anteriores" })).toBeNull();
    expect(within(head).queryByRole("button", { name: "Próximas abas" })).toBeNull();
  });

  test("pointer drag scrolls horizontally and suppresses accidental tab clicks, while small presses still select", async () => {
    const { el, server } = await openOverflowing();
    // Start from the left end.
    el.scrollLeft = 0;
    await act(async () => fireEvent.scroll(el));
    await settle(2);

    const firstTab = tabs()[0] as HTMLElement;
    const reopenBefore = server.calls.reopen.length;

    // Drag left by 160px on a tab: scrolls right and does NOT switch tabs on release.
    await act(async () => {
      fireEvent.pointerDown(firstTab, { button: 0, pointerId: 1, pointerType: "mouse", clientX: 200 });
      fireEvent.pointerMove(el, { pointerId: 1, pointerType: "mouse", clientX: 40 });
    });
    expect(el.hasAttribute("data-panning")).toBe(true);
    expect(el.scrollLeft).toBe(160);

    await act(async () => {
      fireEvent.pointerUp(el, { pointerId: 1, pointerType: "mouse", clientX: 40 });
      fireEvent.click(firstTab);
    });
    await settle(4);
    expect(el.hasAttribute("data-panning")).toBe(false);
    expect(server.calls.reopen.length).toBe(reopenBefore);
    expect(active()).toBe("Lançamento");

    // Touch pointers leave native touch scrolling untouched.
    await act(async () => {
      fireEvent.pointerDown(firstTab, { button: 0, pointerId: 2, pointerType: "touch", clientX: 200 });
      fireEvent.pointerMove(el, { pointerId: 2, pointerType: "touch", clientX: 100 });
      fireEvent.pointerUp(el, { pointerId: 2, pointerType: "touch", clientX: 100 });
    });
    expect(el.scrollLeft).toBe(160);

    // A short press (under 5px slop) still clicks and selects the tab.
    await act(async () => {
      fireEvent.pointerDown(firstTab, { button: 0, pointerId: 3, pointerType: "mouse", clientX: 50 });
      fireEvent.pointerMove(el, { pointerId: 3, pointerType: "mouse", clientX: 52 });
      fireEvent.pointerUp(el, { pointerId: 3, pointerType: "mouse", clientX: 52 });
      fireEvent.click(firstTab);
    });
    await settle(10);
    expect(active()).toBe("Planejamento");
  });

  test("mouse wheel and horizontal trackpad scroll move the strip and leave edge gestures free", async () => {
    const { el } = await openOverflowing();
    el.scrollLeft = 0;
    await act(async () => fireEvent.scroll(el));
    await settle(2);

    // Vertical mouse wheel down scrolls horizontally right.
    const down = new WheelEvent("wheel", { deltaY: 120, deltaX: 0, cancelable: true, bubbles: true });
    await act(async () => {
      el.dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);
    expect(el.scrollLeft).toBe(120);

    // Trackpad horizontal swipe scrolls right further.
    const swipe = new WheelEvent("wheel", { deltaX: 80, deltaY: 4, cancelable: true, bubbles: true });
    await act(async () => {
      el.dispatchEvent(swipe);
    });
    expect(swipe.defaultPrevented).toBe(true);
    expect(el.scrollLeft).toBe(200);

    // At scrollLeft 0, scrolling further left is not hijacked.
    el.scrollLeft = 0;
    const atStart = new WheelEvent("wheel", { deltaX: -60, deltaY: 0, cancelable: true, bubbles: true });
    await act(async () => {
      el.dispatchEvent(atStart);
    });
    expect(atStart.defaultPrevented).toBe(false);
    expect(el.scrollLeft).toBe(0);
  });

  test("overflow menu lists every open tab with the active one marked and selects hidden tabs", async () => {
    const { el } = await openOverflowing(false);
    const head = document.querySelector(".lab-head") as HTMLElement;
    const trigger = within(head).getByRole("button", { name: "Sessões" });

    await act(async () => fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false }));
    await settle(6);

    // All 6 open tabs appear, with the active session marked via aria-current.
    const items = screen().getAllByRole("menuitem");
    expect(items.map((i) => i.textContent?.trim())).toEqual([
      "Planejamento",
      "Design",
      "Campanha",
      "Financeiro",
      "Suporte",
      "Lançamento",
    ]);
    const currentItem = items.find((i) => i.getAttribute("aria-current") === "true");
    expect(currentItem?.textContent?.trim()).toBe("Lançamento");

    // Pick the first tab from the menu: it becomes active and scrolls into view.
    await press(items[0] as HTMLElement);
    expect(active()).toBe("Planejamento");
    expect(el.scrollLeft).toBe(0);
  });

  test("overflow menu shows both open tabs and closed sessions when both exist", async () => {
    await openOverflowing(true);
    const head = document.querySelector(".lab-head") as HTMLElement;
    const trigger = within(head).getByRole("button", { name: "Sessões" });

    await act(async () => fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false }));
    await settle(6);

    const menu = screen().getByRole("menu");
    expect(menu.textContent).toContain("Abas abertas");
    expect(menu.textContent).toContain("Outras sessões");
  });

  test("keyboard navigation moves focus across all tabs and scrolls the focused tab into view", async () => {
    const { el, geo } = await openOverflowing();
    // Move to the first tab and verify End jumps focus and scroll all the way to the last tab.
    await press(tabs()[0] as HTMLElement);
    expect(active()).toBe("Planejamento");
    expect(el.scrollLeft).toBe(0);
    geo.attachTabRects();

    const first = tabs()[0] as HTMLElement;
    const last = tabs().at(-1) as HTMLElement;
    first.focus();

    await act(async () => fireEvent.keyDown(first, { key: "End" }));
    expect(document.activeElement).toBe(last);
    expect(el.scrollLeft).toBe(el.scrollWidth - el.clientWidth);

    await act(async () => fireEvent.keyDown(last, { key: "Home" }));
    expect(document.activeElement).toBe(first);
    expect(el.scrollLeft).toBe(0);
  });
});

test("parallel tabs switch message channels without ever resetting or reopening a session", async () => {
  const state = seedState();
  withChatPrefs(state, { advanced: false });
  const base = seedDm(state, { type: "agent", id: ADA_ID }, { body: "Only in the original" });
  const api = createFakeApi(state);
  const server = fakeSessions([]);
  api.sessions = server.api;
  const entries = [{ id: base, name: null, title: "Original", used: true, startedAt: tick() }];
  api.dms.tabs = async () => ({ tabs: entries.slice() });
  api.dms.open = async (_org, _target, key) => {
    expect(key).toBeTruthy();
    const id = "independent";
    entries.push({ id, title: "Separate", name: null, used: true, startedAt: tick() });
    state.messages.push({
      ...(state.messages.find((m) => m.channelId === base) as Message),
      id: "reply-2",
      channelId: id,
      body: "Only in the other tab",
    });
    return { channelId: id };
  };
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(12);
  expect(names()).toEqual(["Original"]);
  await press(plus("Ada"));
  expect(tabs()).toHaveLength(2);
  expect(document.querySelector("main")?.textContent).toContain("Only in the other tab");
  expect(document.querySelector("main")?.textContent).not.toContain("Only in the original");
  await press(tabs()[0] as HTMLElement);
  expect(document.querySelector("main")?.textContent).toContain("Only in the original");
  expect(document.querySelector("main")?.textContent).not.toContain("Only in the other tab");
  await press(tabs()[1] as HTMLElement);
  expect(document.querySelector("main")?.textContent).toContain("Only in the other tab");
  cleanup();
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(12);
  expect(active()).toBe("Separate");
  expect(names()).toEqual(["Original", "Separate"]);
  await press(closeOf(tabs()[1] as HTMLElement) as HTMLElement);
  expect(active()).toBe("Original");
  expect(names()).toEqual(["Original"]);
  expect(server.calls).toEqual({ start: 0, reopen: [], rename: [] });
});

test("a window with no choice of its own opens on the conversation said to last, wherever that was", async () => {
  window.sessionStorage.clear();
  const state = seedState();
  withChatPrefs(state, { advanced: false });
  const base = seedDm(state, { type: "agent", id: ADA_ID }, { body: "Dita na web" });
  state.messages.push({
    ...(state.messages.find((m) => m.channelId === base) as Message),
    id: "said-on-the-phone",
    channelId: "from-the-phone",
    body: "Dita no celular",
  });
  const api = createFakeApi(state);
  api.sessions = fakeSessions([]).api;
  const said = (minute: number) => new Date(Date.UTC(2026, 11, 21, 10, minute)).toISOString();
  const entries = [
    { id: "from-the-phone", name: null, title: "Celular", used: true, startedAt: said(5), lastAt: said(9) },
    { id: base, name: null, title: "Web", used: true, startedAt: said(0), lastAt: said(3) },
  ];
  api.dms.tabs = async () => ({ tabs: entries.map((e) => ({ ...e })) });
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(12);
  expect(active()).toBe("Celular");
  expect(document.querySelector("main")?.textContent).toContain("Dita no celular");
  // This window's own choice holds from then on, whatever is said elsewhere.
  (entries[1] as (typeof entries)[number]).lastAt = said(20);
  cleanup();
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(12);
  expect(active()).toBe("Celular");
});

/**
 * The agent answers "where is my earlier conversation?" with its link: it opens that conversation, here, whichever tab
 * was in front and whatever address of the server the agent wrote.
 */
test("a link to one of an agent's conversations opens that one in place, a tab or the first", async () => {
  window.sessionStorage.clear();
  const state = seedState();
  withChatPrefs(state, { advanced: false });
  const base = seedDm(state, { type: "agent", id: ADA_ID }, { body: "" });
  const original = state.messages.find((m) => m.channelId === base) as Message;
  const tab = "00000000-0000-4000-8000-0000000000aa";
  const links = `[Principal](https://outro.exemplo/org/${ORG_ID}/c/${base}) e [atual](${window.location.origin}/org/${ORG_ID}/c/${tab})`;
  original.body = `Todo o histórico. ${links}`;
  state.messages.push({ ...original, id: "in-the-tab", channelId: tab, body: `Histórico zerado. ${links}` });
  const dm = state.dms.find((d) => d.channelId === base);
  if (dm) Object.assign(dm, { tabs: [{ channelId: tab, unread: 0, lastMessage: null, openedAt: tick() }] });
  const api = createFakeApi(state);
  api.sessions = fakeSessions([]).api;
  const said = (minute: number) => new Date(Date.UTC(2026, 11, 21, 10, minute)).toISOString();
  api.dms.tabs = async () => ({
    tabs: [
      { id: tab, name: null, title: "Atual", used: true, startedAt: said(5), lastAt: said(9) },
      { id: base, name: null, title: "Principal", used: true, startedAt: said(0), lastAt: said(3) },
    ],
  });
  const { router } = await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(12);
  const main = () => document.querySelector("main")?.textContent ?? "";
  const follow = async (name: string) => {
    const link = screen().getByRole("link", { name });
    expect(link.getAttribute("target")).toBeNull();
    await act(async () => fireEvent.click(link));
    await settle(12);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/dm/agent/${ADA_ID}`);
  };
  expect(main()).toContain("Histórico zerado");
  await follow("Principal");
  expect(active()).toBe("Principal");
  expect(main()).toContain("Todo o histórico");
  await follow("atual");
  expect(active()).toBe("Atual");
  expect(main()).toContain("Histórico zerado");
  // Again to the one opened before: its page is kept, and still sends to the DM.
  await follow("Principal");
  expect(active()).toBe("Principal");
});
