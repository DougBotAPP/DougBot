import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup, fireEvent } from "@testing-library/react";
import { ADA_ID, createFakeApi, fakePortalOf, ORG_ID, seedDm, seedState } from "./fake-api";
import { type FakePortal, portalItem } from "./fakes/portal";
import { renderApp, settle } from "./render";

/**
 * Conversas on a phone (docs/adr/doug-0055-redesign-vidro.md): the team is one row with its faces, before the groups
 * where there is no client yet (a new workspace sees the team it just made), after the clients' rooms otherwise. A
 * clients' read that fails shows the groups as Grupos and no Alterações widget, never a bar or "0 de clientes".
 */

let media: ReturnType<typeof spyOn> | null = null;

/** Every room had a message, so Conversas lists them (it lists the rooms something was said in). */
const talked = (state: ReturnType<typeof seedState>) => {
  for (const c of state.channels)
    c.lastMessage = {
      id: `last-${c.id}`,
      authorType: "person",
      authorId: null,
      authorName: "Ana",
      preview: "Oi",
      createdAt: new Date().toISOString(),
    };
  return state;
};
afterEach(() => {
  cleanup();
  media?.mockRestore();
  media = null;
});

async function phone(seed: (state: ReturnType<typeof seedState>, portal: FakePortal) => void = () => {}) {
  const real = window.matchMedia.bind(window);
  const narrow = { matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList;
  media = spyOn(window, "matchMedia").mockImplementation((q: string) =>
    q === "(max-width: 760px)" ? narrow : real(q),
  );
  const state = talked(seedState({ authConfig: { approvalPortal: true } }));
  const api = createFakeApi(state);
  seed(state, fakePortalOf.get(api) as FakePortal);
  await renderApp(`/org/${ORG_ID}/home`, { api });
  await settle(12);
  return { state, api };
}

const sections = () => [...document.querySelectorAll(".vd-roster > section")].map((s) => s.getAttribute("aria-label"));

const directs = () => document.querySelector('.vd-roster > section[aria-label="Mensagens diretas"]');

describe("Conversas on a phone: who I talk to", () => {
  test("an agent's row says and opens the tab said to last, with the unread of all of them", async () => {
    await phone((s) => {
      const base = seedDm(s, { type: "agent", id: ADA_ID }, { ago: 60 * 24 * 20, unread: 1, body: "Antiga" });
      const dm = s.dms.find((d) => d.channelId === base);
      const createdAt = new Date().toISOString();
      const lastMessage = { id: "m-tab", body: "Recente", createdAt, authorType: "person" };
      Object.assign(dm as object, { tabs: [{ channelId: "ada-tab", unread: 2, lastMessage, openedAt: createdAt }] });
    });
    const rows = [...(directs()?.querySelectorAll<HTMLAnchorElement>("a.vd-roster__row") ?? [])];
    const row = rows.find((r) => r.getAttribute("href") === `/org/${ORG_ID}/c/ada-tab`);
    expect(row).toBeDefined();
    expect(rows[0]).toBe(row as HTMLAnchorElement);
    expect(row?.querySelector(".vd-roster__text small")?.textContent).toBe("Você: Recente");
    expect(row?.querySelector(".vd-roster__count")?.textContent).toBe("3");
    expect(row?.querySelector(".vd-roster__end small")?.textContent).toMatch(/^\d{2}:\d{2}$/);
  });

  test("with nobody talked to there is no section", async () => {
    await phone((s) => {
      s.dms = [];
    });
    expect(directs()).toBeNull();
  });

  test("past eight, the rest waits behind Ver tudo, but one with something unread", async () => {
    await phone((s) => {
      const base = s.agents.find((a) => a.id === ADA_ID) as (typeof s.agents)[number];
      s.dms = [];
      for (let i = 0; i < 12; i++) {
        s.agents.push({ ...base, id: `many-${i}`, name: `Agente ${i}`, handle: `many${i}` });
        seedDm(s, { type: "agent", id: `many-${i}` }, { ago: i + 1, unread: i === 11 ? 1 : 0 });
      }
    });
    const count = () => directs()?.querySelectorAll("a.vd-roster__row").length;
    expect(count()).toBe(9);
    fireEvent.click(directs()?.querySelector("button") as HTMLButtonElement);
    await settle();
    expect(count()).toBe(12);
  });
});

describe("Conversas on a phone: the team", () => {
  test("no client yet: Seu time before the groups, its faces, how many, and a press opens Equipe", async () => {
    await phone();
    const list = sections();
    expect(list).toContain("Seu time");
    expect(list.indexOf("Seu time")).toBeLessThan(list.indexOf("Grupos"));
    const row = document.querySelector(".vd-roster__row--team") as HTMLAnchorElement;
    expect(row.getAttribute("href")).toBe(`/org/${ORG_ID}/team`);
    expect(row.querySelectorAll(".vd-roster__faces .ac-avatar").length).toBeGreaterThan(0);
    expect(row.textContent).toMatch(/\d+ agentes?/);
  });

  test("with a client's room: Clientes first, Seu time after the groups", async () => {
    await phone((_s, portal) => {
      portal.items = [portalItem({ id: "p1", client: "eng", title: "Post" })];
    });
    const list = sections();
    expect(list).toContain("Clientes");
    expect(list.indexOf("Clientes")).toBeLessThan(list.indexOf("Seu time"));
    expect(list.at(-1)).toBe("Seu time");
  });

  test("a clients' read that fails: Grupos at once, no waiting bar, no Alterações widget", async () => {
    const { api } = await phone();
    void api;
    cleanup();
    media?.mockRestore();
    const real = window.matchMedia.bind(window);
    const narrow = { matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList;
    media = spyOn(window, "matchMedia").mockImplementation((q: string) =>
      q === "(max-width: 760px)" ? narrow : real(q),
    );
    const state = talked(seedState({ authConfig: { approvalPortal: true } }));
    const failing = createFakeApi(state);
    const portal = failing.portal as NonNullable<typeof failing.portal>;
    portal.overview = async () => {
      throw new Error("the portal didn't answer");
    };
    await renderApp(`/org/${ORG_ID}/home`, { api: failing });
    await settle(12);
    expect(document.querySelector(".vd-roster .sidebar__label--wait")).toBeNull();
    expect(sections()).toContain("Grupos");
    expect(document.querySelector('.vd-widget[data-widget="changes"]')).toBeNull();
  });
});
