import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Agent, AgentStatus } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { loadSidebarState } from "@/components/shell-events";
import { createFakeApi, LODI_ID, ORG_ID, seedState, withChatPrefs, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";
import { pointerEvent } from "./side-layout";

/*
 * The team's sectors in the conversations (issue #486): each sector a tab after Não lidas and, on Todas, a part of the
 * list that closes, remembered for the person; then every other conversation in one more part. A workspace with no
 * sector keeps one list.
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
  loadSidebarState();
});

type State = ReturnType<typeof seedState>;
const id = (n: number) => `00000000-0000-4000-8000-${(0xc00 + n).toString(16).padStart(12, "0")}`;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const KIARA = id(1);
const SONY = id(2);
const ROSA = id(3);
const MARK = id(4);
const SOLTO = id(5);

/** A team in two sectors and one agent in none, a person and a group; `big` adds ten more agents to the first. */
function scene({ sectors = true, big = false }: { sectors?: boolean; big?: boolean } = {}): State {
  const state = withChatPrefs(withRightHand(seedState()), {});
  const base = state.agents[0] as Agent;
  const doug = state.agents.find((a) => a.id === LODI_ID) as Agent;
  const agent = (agentId: string, name: string): Agent => ({
    ...base,
    id: agentId,
    name,
    handle: name.toLowerCase().replace(/\W+/g, "-"),
    role: "Equipe",
  });
  const more = big ? Array.from({ length: 10 }, (_, i) => agent(id(20 + i), `Analista ${i + 1}`)) : [];
  state.agents = [
    doug,
    agent(KIARA, "Kiara"),
    agent(SONY, "Sony"),
    agent(ROSA, "Rosa"),
    agent(MARK, "Mark"),
    agent(SOLTO, "Solto"),
    ...more,
  ];
  const me = state.members[0];
  state.messages = [];
  state.dms = [];
  const talk = (agentId: string, name: string, minutes: number, unread = 0) => {
    const channelId = `dm-${agentId}`;
    state.dms.push({ channelId, with: { type: "agent", id: agentId, name, handle: null }, unread });
    state.channelMembers[channelId] = [
      { type: "person", id: me?.userId ?? "" },
      { type: "agent", id: agentId },
    ];
    state.messages.push({
      id: `m-${channelId}`,
      channelId,
      threadId: null,
      author: { type: "agent", id: agentId },
      body: `${name} falou`,
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: ago(minutes),
    });
  };
  talk(LODI_ID, "Doug", 1);
  talk(SONY, "Sony", 5, 2);
  talk(KIARA, "Kiara", 10);
  talk(MARK, "Mark", 20, 1);
  talk(ROSA, "Rosa", 30);
  talk(SOLTO, "Solto", 40);
  state.sidebarView = {
    agentSort: "recent",
    showAllAgents: false,
    pins: { agents: [], channels: [], people: [] },
    hiddenAgents: [],
    folders: [{ id: "f1", name: "Minha pasta", items: [`a:${ROSA}`] }],
  };
  state.agentGroups = sectors
    ? [
        { id: "atd", name: "Atendimento", agentIds: [KIARA, SONY, ...more.map((a) => a.id)], color: "lime" },
        { id: "cri", name: "Criação", agentIds: [ROSA, MARK] },
        // Nobody the person talks to: no tab, no part.
        { id: "vazio", name: "Financeiro", agentIds: [] },
      ]
    : [];
  state.agentStatuses = state.agents.map(
    (a): AgentStatus => ({ agentId: a.id, presence: "online", status: null, working: a.id === MARK }) as AgentStatus,
  );
  return state;
}

const go = async (state: State) => {
  const r = await renderApp(`/org/${ORG_ID}/dm/agent/${KIARA}`, { api: createFakeApi(state) });
  await settle(10);
  return r;
};
const side = () => screen().getByRole("navigation", { name: "Navegação do workspace" });
const all = (selector: string) => [...side().querySelectorAll<HTMLElement>(selector)];
const tabs = () => all('[role="tab"]').map((b) => b.textContent?.trim() ?? "");
const parts = () => all(".lab-side__part").map((p) => p.getAttribute("aria-label"));
const namesIn = (part: string) => {
  const el = all(".lab-side__part").find((p) => p.getAttribute("aria-label") === part);
  if (!el) throw new Error(`no part ${part}`);
  return [...el.querySelectorAll(".lab-side__row-name")].map((n) => n.textContent);
};
const part = (name: string) => {
  const el = all(".lab-side__part").find((p) => p.getAttribute("aria-label") === name);
  if (!el) throw new Error(`no part ${name}`);
  return el;
};
const click = (el: Element) => act(async () => fireEvent.click(el));

describe("the team's sectors in the conversations", () => {
  test("Todas stands in my categories, then the sectors, newest first in each, then the other conversations", async () => {
    await go(scene());
    expect(tabs()).toEqual(["Todas", "Não lidas2", "Atendimento", "Criação", "Minha pasta"]);
    // What I filed in my own category shows there, out of its sector (addendum 2026-12-18).
    expect(parts()).toEqual(["Minha pasta", "Atendimento", "Criação", "Outras conversas"]);
    expect(namesIn("Minha pasta")).toEqual(["Rosa"]);
    expect(namesIn("Atendimento")).toEqual(["Sony", "Kiara"]);
    expect(namesIn("Criação")).toEqual(["Mark"]);
    expect(namesIn("Outras conversas")).toContain("Solto");
    // The Doug stays alone on top, in no part.
    expect(all(".lab-side__part .lab-side__row-name").map((n) => n.textContent)).not.toContain("Doug");
  });

  test("in a category the groups stand on top, then agents and people by their last message, a hairline between", async () => {
    const state = scene();
    const group = state.channels[0] as State["channels"][number];
    const ana = state.members[1] as State["members"][number];
    const dm = "dm-ana";
    state.dms.push({
      channelId: dm,
      with: { type: "person", id: ana.userId, name: ana.name, handle: null },
      unread: 0,
    });
    state.channelMembers[dm] = [
      { type: "person", id: state.members[0]?.userId ?? "" },
      { type: "person", id: ana.userId },
    ];
    state.messages.push({
      id: "m-ana",
      channelId: dm,
      threadId: null,
      author: { type: "person", id: ana.userId },
      body: "Revisei",
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: ago(7),
    });
    if (state.sidebarView)
      state.sidebarView.folders = [
        { id: "f1", name: "Minha pasta", items: [`a:${ROSA}`, `p:${ana.userId}`, `a:${SONY}`, `c:${group.id}`] },
      ];
    await go(state);
    const kinds = () => {
      const list = all(".lab-side__part-body, .lab-side__list--all")[0];
      return [...(list?.children ?? [])].map((li) =>
        li.matches(".lab-side__sep") ? "-" : (li.getAttribute("data-row-key")?.slice(0, 2) ?? ""),
      );
    };
    // Sony 5 minutes ago, the person 7, Rosa 30; the group never spoke and is on top all the same.
    expect(kinds()).toEqual(["c:", "-", "a:", "p:", "a:"]);
    expect(namesIn("Minha pasta").slice(1)).toEqual(["Sony", ana.name, "Rosa"]);
    expect(part("Minha pasta").querySelector(".lab-side__sep")?.getAttribute("aria-hidden")).toBe("true");
    // Agents and people in one line, smaller; the group in two.
    expect(all(".lab-side__part .lab-side__row--one").length).toBeGreaterThan(3);
    expect(
      part("Minha pasta")
        .querySelector('[data-row-key^="c:"] .lab-side__row')
        ?.classList.contains("lab-side__row--one"),
    ).toBe(false);
    // Its own tab stands the same way; a sector with no group has no hairline.
    expect(part("Criação").querySelector(".lab-side__sep")).toBeNull();
    await click(all('[role="tab"]').find((b) => b.textContent?.includes("Minha pasta")) as HTMLElement);
    expect(kinds()).toEqual(["c:", "-", "a:", "p:", "a:"]);
  });

  test("a part closes and stays closed, its head saying who works and what is unread in it", async () => {
    await go(scene());
    const toggle = part("Criação").querySelector(".lab-side__part-toggle") as HTMLElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(part("Criação").querySelector(".lab-side__part-unread")).toBeNull();
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(part("Criação").hasAttribute("data-open")).toBe(false);
    expect(part("Criação").querySelector(".lab-side__part-unread")?.textContent).toBe("1");
    expect(part("Criação").querySelector(".lab-side__part-faces")?.getAttribute("aria-label")).toBe("1 trabalhando");
    await click(toggle.querySelector(".lab-side__part-unread") as HTMLElement);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle.querySelector(".ac-sectormark") as HTMLElement);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // Remembered for this person: the same list drawn again opens closed.
    cleanup();
    await go(scene());
    expect(part("Criação").hasAttribute("data-open")).toBe(false);
    expect(part("Atendimento").hasAttribute("data-open")).toBe(true);
  });

  test("a sector's tab lists its agents alone, with no Doug and no parts", async () => {
    await go(scene());
    const tab = all('[role="tab"]').find((b) => b.textContent?.includes("Criação")) as HTMLElement;
    await click(tab);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(parts()).toEqual([]);
    expect(all(".lab-side__row-name").map((n) => n.textContent)).toEqual(["Mark", "Rosa"]);
    expect(all(".lab-side__doug")).toHaveLength(0);
  });

  test("a long team's sectors start closed, the rest open", async () => {
    await go(scene({ big: true }));
    expect(part("Atendimento").hasAttribute("data-open")).toBe(false);
    expect(part("Criação").hasAttribute("data-open")).toBe(false);
    expect(part("Outras conversas").hasAttribute("data-open")).toBe(true);
  });

  test("a closed sector keeps its own count separate from activity, even with a long name", async () => {
    const state = scene({ big: true });
    const longName = "Estratégia de produto e relacionamento com clientes internacionais";
    state.agentGroups = [
      {
        id: "ads",
        name: "trafego",
        color: "green",
        icon: "bolt",
        agentIds: Array.from({ length: 8 }, (_, index) => id(20 + index)),
      },
      { id: "mkt", name: "marketing", color: "rose", icon: "bulb", agentIds: [ROSA, id(28)] },
      { id: "ops", name: longName, color: "indigo", icon: "chart", agentIds: [SONY, MARK, KIARA, id(29)] },
    ];
    for (const status of state.agentStatuses ?? []) status.working = [SONY, MARK, KIARA].includes(status.agentId);
    if (state.sidebarView) state.sidebarView.folders = [];
    await go(state);
    const marks = (selector: string) => all(`${selector} .ac-sectormark`).map((mark) => mark.getAttribute("src"));
    const tabMarks = marks('[role="tab"]');
    expect(new Set(tabMarks).size).toBe(3);
    expect(marks(".lab-side__part-toggle")).toEqual(tabMarks);
    expect(
      all(".lab-side__part-count")
        .slice(0, 3)
        .map((count) => count.textContent),
    ).toEqual(["8", "2", "4"]);
    const sector = part(longName);
    expect(sector.querySelector(".lab-side__part-name")?.textContent).toBe(longName);
    expect(sector.querySelector(".lab-side__part-count")?.getAttribute("aria-label")).toBe("4 agentes");
    expect(sector.querySelector(".lab-side__part-faces")?.getAttribute("aria-label")).toBe("3 trabalhando");
    expect(sector.querySelector(".lab-side__part-unread")?.textContent).toBe("3");
    expect(sector.querySelector(".lab-side__part-unread")?.getAttribute("aria-label")).toBe("3 mensagens não lidas");
  });

  test("with no sector my category and the rest are the parts; with no category either, one list", async () => {
    await go(scene({ sectors: false }));
    expect(parts()).toEqual(["Minha pasta", "Outras conversas"]);
    expect(tabs()).toEqual(["Todas", "Não lidas2", "Minha pasta"]);
    cleanup();
    const state = scene({ sectors: false });
    if (state.sidebarView) state.sidebarView.folders = [];
    await go(state);
    expect(parts()).toEqual([]);
    expect(tabs()).toEqual(["Todas", "Não lidas2"]);
    expect(all(".lab-side__list--all .lab-side__row-name").length).toBeGreaterThan(4);
  });
});

/*
 * Moved by hand (addendum 2026-12-18): a row dragged up or down and let go on another part goes there. The parts laid
 * out by hand, one under the other (happy-dom lays nothing out): a part's title 40 high, each open row 60.
 */
function layParts() {
  const lay = () => {
    const boxes = new Map<Element, { top: number; bottom: number }>();
    const scroller = side().querySelector(".lab-side__scroll");
    if (!scroller) return boxes;
    boxes.set(scroller, { top: 0, bottom: 4000 });
    let y = 100;
    for (const section of scroller.querySelectorAll<HTMLElement>("section[data-part]")) {
      const top = y;
      y += 40;
      if (section.dataset.open !== undefined)
        for (const li of section.querySelectorAll<HTMLElement>("li[data-row-key]")) {
          const at = Number(/translate3d\(0, (-?[\d.]+)px/.exec(li.style.transform)?.[1] ?? 0);
          boxes.set(li, { top: y + at, bottom: y + 60 + at });
          y += 60;
        }
      boxes.set(section, { top, bottom: y });
      y += 4;
    }
    return boxes;
  };
  const win = document.defaultView as unknown as typeof globalThis;
  return spyOn(win.Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const box = lay().get(this) ?? { top: 0, bottom: 0 };
    return { left: 0, right: 268, width: 268, height: box.bottom - box.top, x: 0, y: box.top, ...box } as DOMRect;
  });
}

const rowOf = (name: string) => {
  const li = all("section[data-part] li[data-row-key]").find(
    (el) => el.querySelector(".lab-side__row-name")?.textContent === name,
  );
  if (!li) throw new Error(`no row ${name}`);
  return li;
};
const middle = (el: Element) => {
  const box = el.getBoundingClientRect();
  return (box.top + box.bottom) / 2;
};
/** Takes a row by its name and holds it over a part's title. */
const hold = async (name: string, over: string) => {
  const row = rowOf(name);
  const from = middle(row);
  await act(async () => {
    row.querySelector(".lab-side__row")?.dispatchEvent(pointerEvent("pointerdown", 40, from));
    document.dispatchEvent(pointerEvent("pointermove", 40, from - 20));
  });
  const y = part(over).getBoundingClientRect().top + 20;
  await act(async () => {
    document.dispatchEvent(pointerEvent("pointermove", 40, y));
  });
  return y;
};
const drag = async (name: string, over: string) => {
  const y = await hold(name, over);
  await act(async () => {
    document.dispatchEvent(pointerEvent("pointerup", 40, y));
  });
  await settle(4);
};

describe("a conversation moved to another part by hand", () => {
  test("let go on a category it goes there; on a sector, the agent goes to that sector for the team", async () => {
    const state = scene();
    await go(state);
    const laid = layParts();
    try {
      await drag("Kiara", "Minha pasta");
      expect(namesIn("Minha pasta")).toEqual(["Kiara", "Rosa"]);
      expect(namesIn("Atendimento")).toEqual(["Sony"]);
      expect(state.sidebarView?.folders?.[0]?.items).toEqual([`a:${ROSA}`, `a:${KIARA}`]);
      expect(state.calls.some((c) => c.method === "agentGroups.move")).toBe(false);

      await drag("Solto", "Criação");
      expect(state.calls.filter((c) => c.method === "agentGroups.move").map((c) => c.args.slice(1))).toEqual([
        [SOLTO, { groupId: "cri", index: undefined }],
      ]);
      expect(namesIn("Criação")).toEqual(["Mark", "Solto"]);
      expect(screen().getByText("Solto foi para o setor Criação")).toBeTruthy();
    } finally {
      laid.mockRestore();
    }
  });

  test("while a row is held an empty category and Fixadas show to take it; let go on Fixadas it is pinned", async () => {
    const state = scene();
    if (state.sidebarView?.folders) state.sidebarView.folders.push({ id: "f2", name: "Vazia", items: [] });
    await go(state);
    expect(parts()).toEqual(["Minha pasta", "Atendimento", "Criação", "Outras conversas"]);
    const laid = layParts();
    try {
      await hold("Solto", "Minha pasta");
      expect(parts()).toEqual([
        "Fixadas",
        "Minha pasta",
        "Vazia",
        "Atendimento",
        "Criação",
        "Financeiro",
        "Outras conversas",
      ]);
      expect(part("Minha pasta").dataset.drop).toBe("");
      const y = part("Fixadas").getBoundingClientRect().top + 20;
      await act(async () => {
        document.dispatchEvent(pointerEvent("pointermove", 40, y));
      });
      expect(part("Fixadas").dataset.drop).toBe("line");
      await act(async () => {
        document.dispatchEvent(pointerEvent("pointerup", 40, y));
      });
      await settle(4);
      expect(parts()).toEqual(["Fixadas", "Minha pasta", "Atendimento", "Criação", "Outras conversas"]);
      expect(namesIn("Fixadas")).toEqual(["Solto"]);
    } finally {
      laid.mockRestore();
    }
  });

  test("who doesn't move agents puts none in another sector, but its own takes it back out of a category", async () => {
    const state = scene();
    const mine = state.me?.organizations[0];
    if (mine) Object.assign(mine, { role: "member", permissions: ["read", "talk_to_agents"] });
    await go(state);
    const laid = layParts();
    try {
      await hold("Kiara", "Criação");
      expect(part("Criação").dataset.drop).toBeUndefined();
      // Nor out of its sector into Outras conversas: let go there, it stays where it was.
      const y = part("Outras conversas").getBoundingClientRect().top + 20;
      await act(async () => {
        document.dispatchEvent(pointerEvent("pointermove", 40, y));
      });
      expect(part("Outras conversas").dataset.drop).toBeUndefined();
      await act(async () => {
        document.dispatchEvent(pointerEvent("pointerup", 40, y));
      });
      await settle(4);
      expect(namesIn("Atendimento")).toEqual(["Sony", "Kiara"]);

      await drag("Rosa", "Criação");
      expect(namesIn("Criação")).toEqual(["Mark", "Rosa"]);
      expect(parts()).not.toContain("Minha pasta");
      expect(state.calls.some((c) => c.method === "agentGroups.move")).toBe(false);
    } finally {
      laid.mockRestore();
    }
  });

  test("a row's menu moves an agent to another sector, for who moves agents", async () => {
    const state = scene();
    await go(state);
    const row = rowOf("Solto").querySelector(".lab-side__row") as HTMLElement;
    await act(async () => fireEvent.contextMenu(row, { clientX: 120, clientY: 300 }));
    await settle(3);
    const menu = screen().getByRole("menu");
    await click(within(menu).getByRole("menuitem", { name: "Atendimento" }));
    await settle(4);
    expect(state.calls.filter((c) => c.method === "agentGroups.move").map((c) => c.args.slice(1))).toEqual([
      [SOLTO, { groupId: "atd", index: undefined }],
    ]);
    expect(namesIn("Atendimento")).toContain("Solto");
  });
});

describe("the categories and the sectors in the person's own order (addendum 2026-12-25)", () => {
  const ORDER = ["group:cri", "lab:folder:f1", "group:atd", "group:vazio"];
  test("the parts and the tabs stand in it, the other conversations last", async () => {
    const state = scene();
    if (state.sidebarView) state.sidebarView.partOrder = ORDER;
    await go(state);
    expect(parts()).toEqual(["Criação", "Minha pasta", "Atendimento", "Outras conversas"]);
    expect(tabs()).toEqual(["Todas", "Não lidas2", "Criação", "Minha pasta", "Atendimento"]);
  });

  test("a title dragged up puts its part there and saves it, the ones out of sight keeping their place", async () => {
    const state = scene();
    await go(state);
    const sections = () => all("section[data-part]");
    const win = document.defaultView as unknown as typeof globalThis;
    const proto = win.HTMLElement.prototype;
    const was = (["offsetTop", "offsetHeight"] as const).map(
      (name) => [name, Object.getOwnPropertyDescriptor(proto, name) as PropertyDescriptor] as const,
    );
    Object.defineProperty(proto, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        return sections().indexOf(this) * 108;
      },
    });
    Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 100 });
    try {
      expect(part("Outras conversas").hasAttribute("data-order")).toBe(false);
      await act(async () => {
        part("Criação")
          .querySelector(".lab-side__part-toggle")
          ?.dispatchEvent(pointerEvent("pointerdown", 40, 230));
        document.dispatchEvent(pointerEvent("pointermove", 40, 20));
        document.dispatchEvent(pointerEvent("pointerup", 40, 20));
        await new Promise((done) => setTimeout(done, 420));
      });
      await settle(4);
      expect(parts()).toEqual(["Criação", "Minha pasta", "Atendimento", "Outras conversas"]);
      expect(state.sidebarView?.partOrder).toEqual(ORDER);
      // The page has it there: nothing of the hand's is left on it.
      expect(sections().map((el) => el.style.transform)).toEqual(["", "", "", ""]);
      expect(all("[data-carried]")).toHaveLength(0);
      expect(part("Criação").hasAttribute("data-open")).toBe(true);
    } finally {
      for (const [name, own] of was) Object.defineProperty(proto, name, own);
    }
  });

  test("its menu moves it too, one place at a time", async () => {
    const state = scene();
    await go(state);
    const open = async () => {
      const title = part("Minha pasta").querySelector(".lab-side__part-toggle") as HTMLElement;
      await act(async () => fireEvent.contextMenu(title, { clientX: 120, clientY: 300 }));
      return within(screen().getByRole("menu"));
    };
    const menu = await open();
    expect(menu.getByRole("menuitem", { name: "Mover para cima" }).hasAttribute("data-disabled")).toBe(true);
    await click(menu.getByRole("menuitem", { name: "Mover para baixo" }));
    await settle(4);
    expect(parts()).toEqual(["Atendimento", "Minha pasta", "Criação", "Outras conversas"]);
  });
});
