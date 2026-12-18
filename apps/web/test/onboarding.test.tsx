import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { DougTeamTemplate, DougTemplateMember, TeamTemplate } from "@dougbot/client";
import { ApiError } from "@dougbot/client";
import type { OnboardingStepId } from "@dougbot/client/lib/onboarding";
import { browserTimezone } from "@dougbot/client/lib/routines";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { connectRequest } from "@/pages/onboarding/AiStep";
import {
  createFakeApi,
  type FakeState,
  fakeAgentBrain,
  fakeMachinesOf,
  GENERAL_ID,
  LODI_ID,
  ORG_ID,
  seedState,
  withRightHand,
} from "./fake-api";
import { createFakeAuth } from "./fake-auth";
import { renderApp, screen, settle } from "./render";

/*
 * The first run (docs/adr/doug-0042-onboarding-curto.md, addendum 2026-11-26): DougBot's desktop first run on the web.
 * Pessoal or Profissional, the company (Profissional), the agent selection, the plan where the workspace waits
 * for one, the AI, the people (Profissional), then the conversation with the Doug. Each screen read from the
 * workspace's data and its furthest stored step.
 */

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const TYPE = "Monte sua equipe de IA.";
const COMPANY = "Sua empresa.";
const TEMPLATES = "Escolha um time pronto.";
const PICK = "Monte seu time.";
const AI = "Conecte uma IA";
const PEOPLE = "Convide sua equipe";

const button = (name: string | RegExp) => screen().getByRole("button", { name });
const heading = () => document.querySelector(".frun__title")?.textContent;
const click = async (el: Element, rounds = 12) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};
const type = async (label: string, value: string) => {
  await act(async () => fireEvent.change(screen().getByLabelText(label), { target: { value } }));
};
const calls = (state: FakeState, method: string) => state.calls.filter((c) => c.method === method);
/** The geometry capture, where CI runs one (`check:geometry`). */
const snapshot = () => (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot?.();
const zones = () => {
  const zone = browserTimezone();
  return { timezone: zone ?? "UTC", memberTimezone: zone ?? undefined };
};

const member = (handle: string, name: string, role: string, extra: Partial<DougTemplateMember> = {}) =>
  ({
    handle,
    name,
    role,
    line: `${name} cuida de ${role.toLowerCase()}.`,
    qg: null,
    channel: handle,
    reportsTo: null,
    needsComputer: false,
    rightHand: false,
    routines: 1,
    skills: 2,
    ...extra,
  }) satisfies DougTemplateMember;
const DOUG: DougTeamTemplate = {
  id: "doug",
  name: "Time Doug",
  sub: "O time da casa",
  description: "O time inteiro da casa.",
  needsComputer: [],
  team: { lead: "O Time Doug.", agents: [], newChannels: [], skills: [], weekly: null, approvals: "", invite: [] },
  members: [
    member("doug", "DOUG", "Gerente da operação", { rightHand: true, channel: null }),
    member("rosa", "ROSA", "Design"),
    member("mark", "MARK", "Tráfego"),
    member("sony", "SONY", "Vídeo"),
    member("copywriter", "Copywriter", "Copy", { reportsTo: "mark" }),
  ],
  picks: { store: ["doug", "rosa", "mark"], clinic: ["doug", "rosa"] },
};
const draft = (name: string, handle: string, role: string) => ({
  name,
  handle,
  role,
  line: `${name} cuida de ${role.toLowerCase()}.`,
  instructions: role,
  appearance: null,
  channel: handle,
  routines: [],
  firstTask: null,
});
/** The gallery as the server sends it for a company: a business's choice of the Doug team. */
const GALLERY: TeamTemplate[] = [
  {
    id: "clinic",
    name: "Clínica ou consultório",
    sub: "Redes sociais e agenda",
    description: "Para uma clínica.",
    team: {
      lead: "",
      agents: [draft("ROSA", "rosa", "Design")],
      newChannels: [],
      skills: [],
      weekly: null,
      approvals: "",
      invite: [],
    },
  },
  {
    id: "store",
    name: "Loja online",
    sub: "Anúncios, artes e redes sociais",
    description: "Para uma loja.",
    team: {
      lead: "",
      agents: [draft("ROSA", "rosa", "Design"), draft("MARK", "mark", "Tráfego")],
      newChannels: [],
      skills: [],
      weekly: null,
      approvals: "",
      invite: [],
    },
  },
];

/** No agent thinks yet, whoever is made later: the AI screen asks for one. */
const noAiYet = (state: FakeState) => {
  Object.defineProperty(state, "aiStatus", {
    configurable: true,
    get: () => ({ any: false, agents: state.agents.map((a) => ({ agentId: a.id, state: "no_ai" as const })) }),
  });
  return state;
};
/** Someone signed up with no workspace yet. */
const newcomer = (opts: { thinks?: boolean } = {}) => {
  const state = seedState({ agents: [] });
  if (state.me) state.me.organizations = [];
  state.teamTemplates = GALLERY;
  state.dougTemplate = DOUG;
  return opts.thinks ? state : noAiYet(state);
};
/** One being set up already; `step`: the furthest one the server keeps. */
const settingUp = (
  opts: { context?: string; step?: OnboardingStepId | string; held?: boolean; personal?: boolean } = {},
) => {
  const state = noAiYet(withRightHand(seedState({ agents: [] })));
  if (state.me)
    state.me.organizations = [
      {
        id: ORG_ID,
        name: "Ateliê Couto",
        role: "owner",
        onboarding: { step: (opts.step ?? "workspace") as OnboardingStepId, generalChannelId: GENERAL_ID },
        ...(opts.held ? { standing: { state: "hold" as const, reason: "payment" } } : {}),
        ...(opts.personal ? { mode: "personal" as const } : {}),
      },
    ];
  if (opts.context) state.context = opts.context;
  state.teamTemplates = GALLERY;
  state.dougTemplate = DOUG;
  if (opts.held) state.authConfig = { billingUrl: "https://billing.example.com" };
  return state;
};
type Router = Awaited<ReturnType<typeof renderApp>>["router"];
const landed = (router: Router) => router.state.location.pathname;

describe("Pessoal or Profissional", () => {
  test("the team over the title, two cards, nothing made until one is tapped", async () => {
    const state = newcomer();
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    expect(heading()).toBe(TYPE);
    expect(document.querySelectorAll(".frun__team .frun__member")).toHaveLength(7);
    expect([...document.querySelectorAll(".frun__card b")].map((b) => b.textContent)).toEqual([
      "Pessoal",
      "Profissional",
    ]);
    // The first screen has no dots: they count the steps after it.
    expect(document.querySelector(".frun__dots")).toBeNull();
    expect(calls(state, "orgs.create")).toEqual([]);
    snapshot();
  });

  test("Pessoal: one call makes it, no company; Doug alone and Conectar depois open the conversation with the Doug", async () => {
    const state = newcomer();
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    await click(button(/Pessoal/), 20);
    expect(calls(state, "orgs.create").map((c) => c.args[0])).toEqual([
      { name: "Pessoal", mode: "personal", ...zones() },
    ]);
    expect(heading()).toBe(PICK);
    expect(document.querySelectorAll(".frun__pick[aria-pressed=true]")).toHaveLength(0);
    expect(screen().getByText("Incluído")).toBeTruthy();
    await click(button("Ver times pessoais prontos"));
    expect(heading()).toBe(TEMPLATES);
    await click(button("Escolher agente por agente"));
    expect(document.querySelector(".frun__dots")?.getAttribute("aria-label")).toBe("Passo 2 de 3");
    snapshot();
    await click(button("Continuar com 1 agente"), 20);
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args[1])).toEqual([{ step: "agents" }]);
    expect(heading()).toBe(AI);
    snapshot();
    await click(button("Conectar depois"), 30);
    // No people step for a personal workspace: it finishes and lands in the Doug's DM.
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args[1])).toEqual([{ step: "agents" }, { finished: true }]);
    expect(landed(router)).toMatch(new RegExp(`^/org/[^/]+/dm/agent/${LODI_ID}$`));
  });

  test("only the owner's explicit choice publishes a name, and a collision lets them edit and retry", async () => {
    const state = newcomer();
    state.authConfig = { tunnelDomain: "mydoug.app" };
    const api = createFakeApi(state);
    const reserve = api.account.reserveTunnelAlias;
    api.account.reserveTunnelAlias = async (label) => {
      if (label === "estudio-aurora") throw new ApiError(409, "tunnel.taken", "Taken");
      return reserve(label);
    };
    await renderApp("/onboarding", { api });
    await settle(10);
    await type("Nome do workspace", "Estúdio Aurora");
    const input = document.querySelector<HTMLInputElement>("#frun-shortcut");
    expect(input?.value).toBe("estudio-aurora");
    expect(calls(state, "account.reserveTunnelAlias")).toHaveLength(0);
    await click(button("Reservar"));
    expect(document.body.textContent).toContain("Esse nome já está em uso");
    await act(async () => fireEvent.change(input as Element, { target: { value: "aurora-design" } }));
    await click(button("Reservar"));
    expect(document.querySelector("a[href='https://aurora-design.mydoug.app']")).not.toBeNull();
    await click(button(/Profissional/), 8);
    expect(calls(state, "orgs.create")).toHaveLength(0);
    const business = screen().getByRole("combobox", { name: "O que a empresa faz" });
    await click(business);
    await click(screen().getByRole("option", { name: "Loja online" }), 4);
    await click(button("Ver time sugerido"), 20);
    expect(heading()).toBe(PICK);
  });

  test("Profissional: the company makes it with its context; individual agent picks; then the AI and the people", async () => {
    const state = newcomer();
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    await click(button(/Profissional/), 8);
    expect(heading()).toBe(COMPANY);
    // The suggestion requires a name and a business type.
    expect(button("Ver time sugerido").hasAttribute("disabled")).toBe(true);
    await type("Nome da empresa", "Ateliê Couto");
    const business = screen().getByRole("combobox", { name: "O que a empresa faz" });
    business.focus();
    await act(async () => fireEvent.keyDown(business, { key: "Enter" }));
    await click(screen().getByRole("option", { name: "Loja online" }), 4);
    await type("Site ou Instagram (opcional)", "@ateliecouto");
    snapshot();
    await click(button("Ver time sugerido"), 20);
    expect(calls(state, "orgs.create").map((c) => c.args[0])).toEqual([{ name: "Ateliê Couto", ...zones() }]);
    expect(state.context).toContain("Site ou Instagram: @ateliecouto");
    // The Doug team agent by agent (doug-0051 addendum 2026-12-06): the business's checked and first, the rest after.
    expect(heading()).toBe(PICK);
    const cards = [...document.querySelectorAll(".frun__pick")];
    expect(cards.map((c) => c.querySelector("b")?.textContent)).toEqual(["Rosa", "Mark", "Sony"]);
    expect(cards.map((c) => c.getAttribute("aria-pressed"))).toEqual(["true", "true", "false"]);
    expect(cards[0]?.textContent).toContain("Monta um carrossel para lançar um produto.");
    expect(cards[1]?.textContent).toContain("Compara as vendas de duas campanhas.");
    expect(cards[2]?.textContent).toContain("Transforma uma gravação em cortes curtos.");
    // MARK's people are no cards: they come with his, and the button counts them.
    expect(cards[1]?.textContent).toContain("Inclui mais 1 especialista");
    expect(button("Continuar com 4 agentes")).toBeTruthy();
    snapshot();
    // Sony checked too, Mark left for the Marketplace.
    await click(cards[2] as Element, 2);
    await click(cards[1] as Element, 2);
    await click(button("Continuar com 3 agentes"), 30);
    expect(calls(state, "agents.applyTeamTemplate").map((c) => c.args.slice(1))).toEqual([
      ["doug", "pt-BR", ["doug", "rosa", "sony"], "add"],
    ]);
    expect(heading()).toBe(AI);
    expect(document.querySelector(".frun__dots")?.getAttribute("aria-label")).toBe("Passo 4 de 5");
    await click(button("Conectar depois"), 20);
    expect(heading()).toBe(PEOPLE);
    snapshot();
    // Invitations are optional: Pular finishes it.
    await click(button("Pular por agora"), 30);
    expect(calls(state, "orgs.saveOnboarding").at(-1)?.args[1]).toEqual({ finished: true });
    expect(landed(router)).toMatch(new RegExp(`/dm/agent/${LODI_ID}$`));
  });

  test("a local installation goes straight from the AI to Doug without offering an unreachable invitation", async () => {
    const state = settingUp({ context: "Loja online.", step: "agents" });
    state.authConfig = { localOnly: true, passwordReset: false };
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(heading()).toBe(AI);
    expect(document.querySelector(".frun__dots")?.getAttribute("aria-label")).toBe("Passo 4 de 4");
    await click(button("Conectar depois"), 30);
    expect(landed(router)).toMatch(new RegExp(`/dm/agent/${LODI_ID}$`));
    expect(calls(state, "orgs.saveOnboarding").at(-1)?.args[1]).toEqual({ finished: true });
    expect(calls(state, "invites.createLink")).toHaveLength(0);
  });

  test("unconfirmed access skips optional invitations without blocking the workspace", async () => {
    const state = settingUp({ context: "Loja online.", step: "ai" });
    const api = createFakeApi(state);
    api.account.authConfig = async () => {
      throw new ApiError(503, "unavailable", "Unavailable");
    };
    const { router } = await renderApp("/onboarding", { api });
    await settle(30);
    expect(landed(router)).toMatch(new RegExp(`/dm/agent/${LODI_ID}$`));
    expect(calls(state, "invites.createLink")).toHaveLength(0);
  });

  test("a reachable self-host without email still offers the invitation link", async () => {
    const state = settingUp({ context: "Loja online.", step: "ai" });
    state.authConfig = { passwordReset: false };
    state.instance = { url: "https://studio.example.com", cloud: false, publicTunnel: { status: "ready" } };
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(heading()).toBe(PEOPLE);
    expect(button("Criar link")).toBeTruthy();
  });

  test("inspecting a lead lists the specialists without selecting them or changing who will be added", async () => {
    const state = settingUp({ context: "Loja online.", step: "workspace" });
    state.dougTemplate = { ...DOUG, present: ["sony"] };
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(20);
    const choices = () =>
      [...document.querySelectorAll(".frun__pick")].map((card) => card.getAttribute("aria-pressed"));
    await click(button("Desmarcar todos"));
    expect(choices()).toEqual(["false", "false", "true"]);
    const details = button("Sobre MARK");
    expect(details.textContent).toContain("+1");
    await click(details);
    const panel = screen().getByRole("dialog", { name: "MARK" });
    expect(panel.textContent).toContain("MARK cuida de tráfego.");
    expect(panel.textContent).toContain("Vem com 1 especialista do time dele");
    expect(panel.querySelectorAll("li")).toHaveLength(1);
    expect(panel.querySelector("li b")?.textContent).toBe("Copywriter");
    expect(panel.querySelector("li")?.textContent).toContain("Copy");
    snapshot();
    await click(button("Fechar"));
    expect(choices()).toEqual(["false", "false", "true"]);
    expect(calls(state, "agents.applyTeamTemplate")).toEqual([]);
    await click(button("Sobre SONY"));
    expect(screen().getByRole("dialog").textContent).toContain("SONY cuida de vídeo.");
    expect(screen().getByRole("dialog").querySelector("ul")).toBeNull();
    await click(button("Fechar"));
    await click(button("Marcar todos"));
    await click(button("Continuar com 4 agentes"), 30);
    expect(calls(state, "agents.applyTeamTemplate")[0]?.args[3]).toEqual(["doug", "rosa", "mark", "copywriter"]);
  });

  test("the Doug team away: its card stands where the team would, and no team takes its place unsaid", async () => {
    const state = settingUp({ context: "Loja online.", step: "workspace" });
    state.dougTemplate = undefined;
    state.dougUnavailable = { cause: "relay_unreachable", retrying: true };
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(20);
    expect(heading()).toBe(TEMPLATES);
    const away = document.querySelector(".frun__grid > .doug-away");
    expect(away).toBe(document.querySelector(".frun__grid")?.firstElementChild ?? null);
    expect(away?.textContent).toContain("O Time Doug ainda não chegou");
    expect(away?.textContent).toContain("Este servidor não alcançou o dougbot.app. Ele continua tentando.");
    expect(button("Só o Doug")).toBeTruthy();
    snapshot();
    // The relay is back: the team takes the notice's place.
    state.dougTemplate = DOUG;
    state.dougUnavailable = undefined;
    await click(button("Tentar de novo"), 20);
    expect(document.querySelector(".doug-away")).toBeNull();
    expect(heading()).toBe(PICK);
    expect(document.querySelectorAll(".frun__pick")).toHaveLength(3);
  });

  test("with the Doug team away, a business team is offered as the basic one and made only as that", async () => {
    const state = settingUp({ context: "Loja online.", step: "workspace" });
    state.dougTemplate = undefined;
    state.dougUnavailable = { cause: "relay_unreachable", retrying: true };
    state.teamTemplates = (state.teamTemplates ?? []).map((x) => ({ ...x, basic: true }));
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(20);
    const cards = [...document.querySelectorAll(".frun__tpl")];
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(card.textContent).toContain("Versão básica, sem o Time Doug");
      expect(card.textContent).not.toContain("Recomendado");
    }
    await click(cards[0] as Element, 30);
    expect(calls(state, "agents.applyTeamTemplate")[0]?.args.at(-1)).toBe("basic");
  });

  test("a gallery answered just before the team opened is read again: no basic card beside the Doug team", async () => {
    const state = settingUp({ context: "Loja online.", step: "workspace" });
    const here = state.teamTemplates ?? [];
    state.dougTemplate = DOUG;
    state.teamTemplates = here.map((x) => ({ ...x, basic: true }));
    const api = createFakeApi(state);
    const read = api.agents.teamTemplates;
    api.agents.teamTemplates = async (...args) => {
      const answered = await read(...args);
      // The texts opened right after this answer left the server.
      state.teamTemplates = here;
      return answered;
    };
    await renderApp("/onboarding", { api });
    await settle(30);
    expect(heading()).toBe(PICK);
    expect(document.querySelectorAll(".frun__pick")).toHaveLength(3);
    expect(document.body.textContent).not.toContain("Versão básica, sem o Time Doug");
    expect(calls(state, "agents.teamTemplates")).toHaveLength(2);
  });

  test("a workspace that thinks already never asks for an AI", async () => {
    const state = newcomer({ thinks: true });
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    await click(button(/Pessoal/), 20);
    await click(button("Continuar com 1 agente"), 40);
    expect(landed(router)).toMatch(/\/dm\/agent\//);
  });
});

describe("a workspace being set up resumes from its data", () => {
  test("a new workspace offers my other computers without granting access or blocking Skip", async () => {
    const state = settingUp({ personal: true });
    const api = createFakeApi(state);
    const source = {
      id: "source-pc",
      name: "Mac da Ana",
      os: "darwin",
      online: true,
      orgId: "source",
      orgName: "Estúdio",
    };
    api.machines.accountMachines = async (orgId) =>
      orgId === ORG_ID
        ? [
            {
              ...source,
              id: "second",
              name: `Notebook da Ana ${"Estúdio".repeat(10)}`,
              state: "available",
              online: false,
            },
            { ...source, state: "linked" },
          ]
        : [];
    await renderApp("/onboarding", { api });
    await settle(14);
    expect(heading()).toBe(PICK);
    expect(button(/Mac da Ana.*Estúdio/)).toBeTruthy();
    expect(screen().queryByRole("button", { name: /Notebook da Ana/ })).toBeNull();
    snapshot();
    await click(button(/Ver todos os computadores/));
    expect(button(/Notebook da Ana.*desligado/)).toBeTruthy();
    snapshot();
    await click(button(/Ver menos/));
    expect(screen().queryByRole("button", { name: /Notebook da Ana/ })).toBeNull();
    await click(button(/Mac da Ana.*Estúdio/));
    const dialog = screen().getByRole("dialog", { name: "Conectar Mac da Ana" });
    expect(dialog.textContent).toContain("Ateliê Couto");
    expect(dialog.textContent).toContain("Estúdio");
    expect(dialog.textContent).not.toContain("terminal");
    snapshot();
    await click(button("Cancelar"));
    await click(button("Continuar com 1 agente"), 24);
    expect(heading()).toBe(AI);
    expect(button(/Mac da Ana/)).toBeTruthy();
    expect(calls(state, "machines.link")).toHaveLength(0);
    expect(calls(state, "sandbox.setTarget")).toHaveLength(0);
    snapshot();
  });

  test("a computer paired before picking the team can be assigned at the AI step without another pairing", async () => {
    const state = settingUp({ personal: true, step: "agents" });
    state.agents.push(...seedState().agents);
    const api = createFakeApi(state);
    const local = { id: "local-computer", name: "Studio", os: "darwin" as const, online: true };
    fakeMachinesOf.get(api)?.pair({ ...local, kind: "connected" });
    api.machines.accountMachines = async () => [
      { ...local, state: "native", orgName: "Ateliê Couto", orgId: ORG_ID },
      { ...local, id: "foreign", state: "available", orgName: "Estúdio", orgId: "source" },
    ];
    await renderApp("/onboarding", { api });
    await settle(14);
    expect(heading()).toBe(AI);
    expect(document.querySelector(".dv-known")).toBeNull();
    expect(screen().queryByRole("button", { name: "Conectar um computador" })).toBeNull();
    await click(button("Qual computador cada agente usa"), 10);
    expect(screen().getByRole("dialog", { name: "Qual computador cada agente usa" })).toBeTruthy();
    expect(screen().queryByRole("button", { name: /Outro computador/ })).toBeNull();
    expect(screen().getByRole("combobox", { name: "Computador de Ada" })).toBeTruthy();
    expect(screen().queryByRole("combobox", { name: "Computador de Doug" })).toBeNull();
    expect(calls(state, "devices.createLink")).toHaveLength(0);
    expect(calls(state, "sandbox.setTarget")).toHaveLength(0);
    snapshot();
  });

  test("no context yet: the company; its context saved: the teams; its team left: the AI", async () => {
    for (const [opts, at] of [
      [{}, COMPANY],
      [{ context: "Loja online." }, PICK],
      [{ context: "Loja online.", step: "agents" }, AI],
      // An older page's step names: "brand" read as "agents".
      [{ context: "Loja online.", step: "brand" }, AI],
    ] as const) {
      await renderApp("/onboarding", { api: createFakeApi(settingUp(opts)) });
      await settle(14);
      expect({ opts, at: heading() }).toEqual({ opts, at });
      cleanup();
    }
  });

  test("personal picks use the available agents, with the right hand and no company or invitations", async () => {
    const state = settingUp({ personal: true });
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(14);
    await click(button(/^Rosa/));
    await click(button("Continuar com 2 agentes"), 30);
    expect(calls(state, "agents.applyTeamTemplate")[0]?.args.slice(1)).toEqual([
      "doug",
      "pt-BR",
      ["doug", "rosa"],
      "add",
    ]);
    expect(heading()).toBe(AI);
    expect(screen().getByText("MacBook")).toBeTruthy();
    await click(button(/Outros planos/));
    expect(screen().getAllByRole("button", { name: /OpenCode/ }).length).toBeGreaterThan(0);
  });

  test("without a paired computer a key works directly and the plan opens the pairing dialog in place", async () => {
    const state = settingUp({ context: "Loja online.", step: "agents" });
    const api = createFakeApi(state);
    api.agents.brain = async (_, id) => fakeAgentBrain(id, { computer: null, machines: [] });
    const { router } = await renderApp("/onboarding", { api });
    await settle(16);
    expect(screen().queryByRole("button", { name: /^Claude/ })).toBeNull();
    expect(button(/^Chave de API/)).toBeTruthy();
    snapshot();
    await click(button(/^Usar meu plano/), 24);
    expect(screen().getByRole("dialog", { name: "Conectar um dispositivo" })).toBeTruthy();
    expect(landed(router)).toBe("/onboarding");
    expect(calls(state, "orgs.saveOnboarding")).toHaveLength(0);
  });

  test("missing permissions hide pairing, API keys and invitations, while leaving a way into the workspace", async () => {
    const state = settingUp({ context: "Loja online.", step: "agents" });
    const api = createFakeApi(state);
    const me = api.account.me;
    api.account.me = async () => {
      const current = await me();
      if (!current) return null;
      return { ...current, organizations: current.organizations.map((o) => ({ ...o, permissions: ["read"] })) };
    };
    api.agents.brain = async (_, id) => fakeAgentBrain(id, { computer: null, machines: [] });
    await renderApp("/onboarding", { api });
    await settle(14);
    expect(screen().queryByRole("button", { name: /^Chave de API/ })).toBeNull();
    expect(screen().queryByRole("button", { name: /^Usar meu plano/ })).toBeNull();
    expect(screen().getByText(/Peça a quem administra o espaço/)).toBeTruthy();
    await click(button("Conectar depois"), 16);
    expect(button("Abrir conversa")).toBeTruthy();
    expect(document.querySelector("#onb-people-emails, .invite-link")).toBeNull();
  });

  test("the server can send an extra agent with its own example and a long name", async () => {
    const state = settingUp({ context: "Loja online" });
    const extra = member("support", "ConsultoriaInternacionalParaDistribuidores".repeat(2), "Operações e atendimento");
    state.dougTemplate = { ...DOUG, members: [...DOUG.members, extra] };
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(14);
    expect(screen().getByText(extra.line)).toBeTruthy();
    expect(button(/^Consultoria/).getAttribute("aria-pressed")).toBe("false");
    snapshot();
  });

  test("a key connected here confirms the server status before opening the personal conversation", async () => {
    const state = settingUp({ personal: true, step: "agents" });
    const api = createFakeApi(state);
    api.agents.brain = async (_, id) => fakeAgentBrain(id, { computer: null, machines: [] });
    const add = api.agents.addCredential;
    api.agents.addCredential = async (orgId, input) => {
      const result = await add(orgId, input);
      Object.defineProperty(state, "aiStatus", {
        value: { any: true, agents: [{ agentId: LODI_ID, state: "ready" }] },
      });
      return result;
    };
    const { router } = await renderApp("/onboarding", { api });
    await settle(14);
    await click(button(/^Chave de API/), 20);
    const dialog = within(screen().getByRole("dialog"));
    await act(async () =>
      fireEvent.change(dialog.getByLabelText("Cole aqui"), { target: { value: "sk-ant-api03-abcdefghijklmnop" } }),
    );
    await click(dialog.getByRole("button", { name: "Salvar chave" }), 30);
    expect(heading()).toBe("Sua IA está conectada");
    await act(async () => fireEvent.keyDown(document, { key: "Escape" }));
    await settle(8);
    expect(screen().getByText("IA pronta")).toBeTruthy();
    expect(calls(state, "orgs.saveOnboarding")).toHaveLength(0);
    snapshot();
    await click(button("Abrir conversa"), 24);
    expect(landed(router)).toMatch(/\/dm\/agent\//);
  });

  test("going back from invitations or AI never makes a second workspace or rewinds a saved step", async () => {
    const state = settingUp({ context: "Loja online.", step: "ai" });
    state.authConfig = { passwordReset: false };
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(14);
    expect(heading()).toBe(PEOPLE);
    expect(screen().getByText("Ateliê Couto")).toBeTruthy();
    snapshot();
    await click(button("Voltar"));
    expect(heading()).toBe(AI);
    await click(button("Voltar"));
    expect(heading()).toBe(PICK);
    await click(button("Voltar"));
    expect(heading()).toBe(COMPANY);
    await type("Nome da empresa", "Ateliê Novo");
    await click(button("Ver time sugerido"), 20);
    expect(heading()).toBe(PICK);
    await click(button("Só o Doug"));
    expect(heading()).toBe(PEOPLE);
    expect(calls(state, "orgs.create")).toHaveLength(0);
    expect(calls(state, "orgs.saveOnboarding")).toHaveLength(0);
    expect(calls(state, "agents.applyTeamTemplate")).toHaveLength(0);
  });

  test("waiting for its first plan (DougBot Cloud): the plan before the AI, kept as shown", async () => {
    const state = settingUp({ context: "Loja online.", step: "agents", held: true });
    // The billing service's plan list can't be read: the plan is named generically.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    try {
      await renderApp("/onboarding", { api: createFakeApi(state) });
      await settle(14);
      expect(heading()).toBe("Ligue o time");
      expect(calls(state, "orgs.saveOnboarding").map((c) => c.args[1])).toEqual([{ step: "plan" }]);
      snapshot();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("the first screen's other cases", () => {
  test("where new workspaces take an invitation: said, and the cards stay off", async () => {
    const state = newcomer();
    if (!state.me) throw new Error("no me");
    state.me.user = { ...state.me.user, canCreateWorkspace: false, emailVerified: true };
    state.authConfig = { ...state.authConfig, supportEmail: "suporte@dougbot.app" };
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(8);
    expect([...document.querySelectorAll(".frun__note")].map((n) => n.textContent)).toEqual([
      "Novos workspaces precisam de convite por enquanto. Peça um em suporte@dougbot.app.",
    ]);
    expect(button(/Pessoal/).hasAttribute("disabled")).toBe(true);
    expect(button(/Profissional/).hasAttribute("disabled")).toBe(true);
  });

  test("owning a workspace that waits for its plan: another is refused, with the way to that one", async () => {
    const state = newcomer();
    const api = createFakeApi(state);
    api.orgs.create = async () => {
      throw new ApiError(402, "org.create_unpaid", "Pay first", { orgId: "org-unpaid" });
    };
    await renderApp("/onboarding", { api });
    await settle(8);
    await click(button(/Pessoal/), 10);
    expect(screen().getByRole("alert").textContent).toContain("plano");
  });

  test("Sair: the account signs out, to sign-in", async () => {
    const { auth, calls: authCalls } = createFakeAuth();
    const state = newcomer();
    const signOut = auth.signOut;
    auth.signOut = async () => {
      await signOut();
      state.me = null;
    };
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state), auth });
    await settle(4);
    const me = button("Sua conta");
    me.focus();
    await act(async () => {
      fireEvent.keyDown(me, { key: "Enter" });
      fireEvent.keyUp(me, { key: "Enter" });
    });
    await settle(2);
    await click(screen().getByRole("menuitem", { name: "Sair" }), 6);
    expect(authCalls.map((c) => c.method)).toEqual(["signOut"]);
    expect(router.state.location.pathname).toBe("/login");
    storage.remove(STORAGE_KEYS.signedOut);
  });
});

test("Connect for the whole team, or for the Doug alone", () => {
  const team = [LODI_ID, "a2"];
  expect(connectRequest("claude", team)).toEqual({ agentIds: team, start: "claude" });
  expect(connectRequest("claude", [LODI_ID])).toEqual({ agentId: LODI_ID, start: "claude" });
});
