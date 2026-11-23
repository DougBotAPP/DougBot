import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { DougTeamTemplate, DougTemplateMember } from "@dougbot/client";
import type { OnboardingStepId } from "@dougbot/client/lib/onboarding";
import { shownName } from "@dougbot/client/lib/shown-name";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, type FakeState, fakeDevicesOf, GENERAL_ID, ORG_ID, seedState, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * The Doug team in the onboarding (docs/adr/doug-0030-time-doug.md), on the web: since docs/adr/doug-0042-onboarding-
 * curto.md it is a company's whole team step, "Quem entra no seu time?" (every box checked, the right hand fixed, the
 * QG de Tráfego's team under its MARK), with no card before it and no brand or computer step after it.
 */

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const button = (name: string | RegExp) => screen().getByRole("button", { name });
const click = async (el: Element, rounds = 10) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};
const calls = (state: FakeState, method: string) => state.calls.filter((c) => c.method === method);
const heading = () => document.querySelector(".onb__title")?.textContent;
/** The row of "Quem entra" whose name is `name`, as the screen shows it (its box, its face, its role). */
const rowOf = (name: string) =>
  [...document.querySelectorAll(".onb-who__row")].find(
    (r) => r.querySelector("b")?.textContent === shownName(name),
  ) as HTMLElement;

/** A member of the Doug team's template, as `GET …/team-templates` lists it. */
const member = (
  handle: string,
  name: string,
  role: string,
  extra: Partial<DougTemplateMember> = {},
): DougTemplateMember => ({
  handle,
  name,
  role,
  line: `${name} cuida de ${role.toLowerCase()}.`,
  qg: null,
  channel: null,
  reportsTo: null,
  needsComputer: false,
  rightHand: false,
  routines: 1,
  skills: 2,
  ...extra,
});

/** The Doug team's template: the right hand, ROSA, and the QG de Tráfego (its MARK and two under it). */
const DOUG: DougTeamTemplate = {
  id: "doug",
  name: "Time Doug",
  sub: "Design, vídeo, tráfego, estratégia, social media, código e financeiro",
  description: "O time inteiro da casa.",
  team: {
    lead: "O Time Doug.",
    agents: [],
    newChannels: [],
    skills: [],
    weekly: null,
    approvals: "",
    invite: [],
  },
  members: [
    member("doug", "DOUG", "Gerente da operação", { rightHand: true, skills: 18 }),
    member("rosa", "ROSA", "Diretora de arte", { qg: "design", channel: "qg-design", needsComputer: true, skills: 6 }),
    member("mark", "MARK", "Líder do QG de Tráfego", { qg: "trafego", channel: "qg-trafego", skills: 3 }),
    member("copywriter", "Copywriter", "Copywriter do QG de Tráfego", {
      qg: "trafego",
      channel: "qg-trafego",
      reportsTo: "mark",
      skills: 2,
    }),
    member("operador", "Operador", "Operador do QG de Tráfego", {
      qg: "trafego",
      channel: "qg-trafego",
      reportsTo: "mark",
      needsComputer: true,
      skills: 1,
    }),
  ],
  needsComputer: ["rosa", "operador"],
};

/** A company being set up, what it does said: its team step, the Doug team's list, comes next. */
const atTeam = (extra: Partial<FakeState> = {}, step: OnboardingStepId | string = "workspace") => {
  const state = withRightHand(seedState({ agents: [] }));
  if (state.me)
    state.me.organizations = [
      {
        id: ORG_ID,
        name: "Padaria Aurora",
        role: "owner",
        onboarding: { step: step as OnboardingStepId, generalChannelId: GENERAL_ID },
      },
    ];
  state.context = "Padaria";
  state.dougTemplate = DOUG;
  Object.assign(state, extra);
  return state;
};

/** The onboarding open on the team step. */
async function openTeam(state: FakeState, api = createFakeApi(state)) {
  const r = await renderApp("/onboarding", { api });
  await settle(14);
  return r;
}
const WHO = "Quem entra no seu time?";
const box = (name: string) => rowOf(name).querySelector("[role='checkbox']") as HTMLElement;

describe('"Quem entra no seu time?", a company\'s team step', () => {
  test("straight after the company: every box checked, the right hand fixed, the QG's team under its MARK", async () => {
    await openTeam(atTeam());
    expect(heading()).toBe(WHO);
    // No card before it: how the team starts is no question of its own any more.
    expect(screen().queryByRole("radio")).toBeNull();
    const rows = document.querySelectorAll(".onb-who__list .onb-who__row");
    expect(rows.length).toBe(DOUG.members?.length ?? 0);
    const boxes = screen().getAllByRole("checkbox");
    expect(boxes.length).toBe((DOUG.members?.length ?? 1) - 1);
    for (const b of boxes) expect(b.getAttribute("data-state")).toBe("checked");
    const lead = [...rows].find((r) => r.textContent?.includes("Doug"));
    expect(lead?.querySelector("[role='checkbox']")).toBeNull();
    expect(lead?.textContent).toContain("Fica");
    const group = document.querySelector(".onb-who__team");
    expect(group?.textContent).toContain("Copywriter");
    expect(group?.textContent).toContain("Operador");
    const side = document.querySelector(".onb-who__side") as HTMLElement;
    expect(side.querySelector("dd")?.textContent).toBe("5");
    expect(side.querySelector("dt")?.textContent).toBe("agentes no time");
  });

  test("unchecking a box moves the count and the handles sent to the server, the right hand always kept", async () => {
    const state = atTeam();
    await openTeam(state);
    await click(box("ROSA"), 6);
    expect(document.querySelector(".onb-who__counts dd")?.textContent).toBe("4");
    await click(box("Operador"), 6);
    await click(button("Criar o time"), 20);
    const [applied] = calls(state, "agents.applyTeamTemplate");
    expect(applied?.args[1]).toBe("doug");
    expect(applied?.args[3]).toEqual(["doug", "mark", "copywriter"]);
  });

  test("the business picked on the company step checks its agents and leaves the rest unchecked", async () => {
    // docs/adr/doug-0051-team-by-business.md: a clinic starts without the traffic team, a tap away.
    const state = atTeam({
      context: "Clínica ou consultório",
      dougTemplate: { ...DOUG, picks: { clinic: ["doug", "rosa"] } },
    });
    await openTeam(state);
    expect(box("ROSA").getAttribute("data-state")).toBe("checked");
    for (const name of ["MARK", "Copywriter", "Operador"])
      expect(box(name).getAttribute("data-state")).toBe("unchecked");
    expect(document.querySelector(".onb-who__counts dd")?.textContent).toBe("2");
    // The person adds someone back; what they chose is what is made.
    await click(box("MARK"), 6);
    await click(button("Criar o time"), 20);
    const [applied] = calls(state, "agents.applyTeamTemplate");
    expect(applied?.args[3]).toEqual(["doug", "rosa", "mark", "copywriter", "operador"]);
  });

  test("an agent that needs a computer says so, with no way to connect one here", async () => {
    await openTeam(atTeam());
    expect(rowOf("ROSA").textContent).toContain("precisa de um computador do agente");
    // The computer comes up when an agent needs it, never as part of the onboarding (doug-0042).
    expect(screen().queryByRole("button", { name: "Conectar computador" })).toBeNull();
  });

  test("every box unchecked: there is no team to make, so the button waits and says why", async () => {
    const state = atTeam();
    await openTeam(state);
    await click(box("ROSA"), 6);
    await click(box("MARK"), 6);
    expect(document.querySelector(".onb-who__counts dd")?.textContent).toBe("1");
    const create = button("Criar o time") as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(document.querySelector(".onb__help")?.textContent).toBe("Marque pelo menos um agente do Time Doug.");
    await click(create, 10);
    expect(calls(state, "agents.applyTeamTemplate")).toHaveLength(0);
    expect(heading()).toBe(WHO);
  });

  test("unchecking the MARK unchecks and switches off its whole team", async () => {
    await openTeam(atTeam());
    await click(box("MARK"), 6);
    expect(box("MARK").getAttribute("data-state")).toBe("unchecked");
    for (const name of ["Copywriter", "Operador"]) {
      expect(box(name).getAttribute("data-state")).toBe("unchecked");
      expect((box(name) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(document.querySelector(".onb-who__counts dd")?.textContent).toBe("2");
    await click(box("MARK"), 6);
    expect(document.querySelector(".onb-who__counts dd")?.textContent).toBe("5");
  });

  test("the choices survive going back to the company and on again", async () => {
    await openTeam(atTeam());
    await click(box("ROSA"), 6);
    await click(button("Voltar"), 12);
    expect(heading()).toBe("Conte sobre a sua empresa");
    await click(button("Continuar"), 14);
    expect(heading()).toBe(WHO);
    expect(box("ROSA").getAttribute("data-state")).toBe("unchecked");
  });

  test("with a computer in the workspace, what needs one stops saying so", async () => {
    const state = atTeam();
    const app = createFakeApi(state);
    const devices = fakeDevicesOf.get(app) as NonNullable<ReturnType<typeof fakeDevicesOf.get>>;
    devices.set({
      devices: [
        {
          id: "00000000-0000-4000-8000-000000000901",
          machineKind: "connected",
          name: "Escritório",
          os: "linux",
          arch: "x64",
          hostname: "office-1",
          cpus: null,
          memoryGb: null,
          ownerUserId: null,
          belongsToWorkspace: true,
          spill: { own: true, others: false },
          systemMode: false,
          audience: { mode: "everyone", userIds: [], roleIds: [] },
          status: { kind: "ready" },
          maxTasks: 1,
          toolchains: {},
          lastSeenAt: new Date().toISOString(),
          mayUse: true,
          mayManage: true,
          phones: [],
        },
      ],
      requests: [],
    });
    await openTeam(state, app);
    expect(rowOf("ROSA").textContent).not.toContain("precisa de um computador do agente");
  });
});

describe("the rail on the team step", () => {
  test('"Seu time" carries no "Depois" while the team is being made', async () => {
    await openTeam(atTeam());
    const team = [...document.querySelectorAll(".onb__step")].find((s) => s.textContent?.includes("Seu time"));
    expect(team?.textContent).not.toContain("Depois");
  });

  test("the eyebrow and the count move together, the same index+1", async () => {
    await openTeam(atTeam());
    const eyebrow = document.querySelector(".onb__eyebrow")?.textContent ?? "";
    const count = document.querySelector(".onb__progress-text")?.textContent ?? "";
    expect(eyebrow).toBe("Passo 2 de 4");
    expect(count).toContain("2 de 4");
    expect(count).toContain("Faltam 3 etapas");
  });
});

describe("making the Doug team", () => {
  test("creating the team goes on to the AI, never to a brand step, the brand waiting or not", async () => {
    const state = atTeam();
    state.aiStatus = { any: false, agents: [] };
    Object.defineProperty(state, "aiStatus", {
      configurable: true,
      get: () => ({ any: false, agents: state.agents.map((a) => ({ agentId: a.id, state: "no_ai" as const })) }),
    });
    await openTeam(state);
    await click(button("Criar o time"), 24);
    // The fake answers as the server: `brandPending` is true once the team is made; no step reads it.
    expect(state.me?.organizations[0]?.onboarding?.brandPending).toBe(true);
    expect(heading()).toBe("Conecte uma IA para o seu time pensar");
    expect([...document.querySelectorAll(".onb__step")].some((s) => s.textContent?.includes("Sua marca"))).toBe(false);
    expect(calls(state, "orgs.brand")).toEqual([]);
    expect(calls(state, "agents.applyTeamTemplate")).toHaveLength(1);
  });

  test("a workspace left on the brand step (`brand` saved, the brand waiting) resumes past it", async () => {
    const state = atTeam({ brandState: { brand: null, pending: true } }, "brand");
    state.agents.push(...seedState().agents);
    const org = state.me?.organizations[0];
    if (org?.onboarding) org.onboarding = { ...org.onboarding, brandPending: true };
    await openTeam(state);
    await settle(6);
    expect(heading()).toBe("Quem trabalha com você?");
    expect(calls(state, "orgs.brand")).toEqual([]);
  });

  test("409 `doug_team.made`: the step goes on as if this press made it, the error cleared", async () => {
    const state = atTeam({ dougMade: true });
    await openTeam(state);
    await click(button("Criar o time"), 24);
    expect(document.querySelector(".onb__error")).toBeNull();
    expect(calls(state, "agents.applyTeamTemplate")).toHaveLength(1);
  });

  test("a second press while the team is being made never makes a second one", async () => {
    const state = atTeam();
    await openTeam(state);
    const create = button("Criar o time") as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(create);
      fireEvent.click(create);
    });
    await settle(20);
    expect(calls(state, "agents.applyTeamTemplate")).toHaveLength(1);
  });
});
