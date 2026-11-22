import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup, within } from "@testing-library/react";
import { createFakeApi, fakePortalOf, ORG_ID, seedState } from "./fake-api";
import { type FakePortal, portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const nav = () => screen().getByRole("navigation", { name: "Navegação do workspace" });
/** The groups' part of the sidebar: its title and its rows' names, the "Grupos" line where it is. */
const part = () => {
  const head = nav().querySelector('[data-section="channels"]') as HTMLElement;
  const rows = [...head.querySelectorAll(".sidebar__item-label, .sidebar__subhead")].map((e) => e.textContent?.trim());
  return { title: head.querySelector(".sidebar__section-head")?.textContent ?? "", rows };
};

async function go(portal: boolean) {
  const state = seedState({ authConfig: { approvalPortal: portal } });
  const api = createFakeApi(state);
  // A portal client whose key is the #eng group's name: that group is its room.
  if (portal) (fakePortalOf.get(api) as FakePortal).items = [portalItem({ id: "p1", client: "eng", title: "Post" })];
  await renderApp(`/org/${ORG_ID}/home`, { api });
  await settle(10);
}

describe("Clientes holds the clients' rooms only (docs/adr/doug-0055-redesign-vidro.md)", () => {
  test("a workspace with no client rooms (a new one, #general and its HQs): the part is Grupos", async () => {
    await go(false);
    const { title, rows } = part();
    expect(title).toContain("Grupos");
    expect(title).not.toContain("Clientes");
    expect(rows).toContain("general");
    expect(rows).not.toContain("Grupos");
  });

  test("with a client's room: Clientes lists it, the team's other groups follow under a Grupos line", async () => {
    await go(true);
    const { title, rows } = part();
    expect(title).toContain("Clientes");
    const line = rows.indexOf("Grupos");
    expect(line).toBeGreaterThan(rows.indexOf("eng"));
    expect(rows.indexOf("general")).toBeGreaterThan(line);
    expect(within(nav()).getByText("Grupos").className).toBe("sidebar__subhead");
  });
});
