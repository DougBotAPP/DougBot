import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, DirectMessage, DougTeamTemplate, DougTemplateMember, TeamTemplate } from "@dougbot/client";
import { ApiError, keys } from "@dougbot/client";
import type { OnboardingStepId } from "@dougbot/client/lib/onboarding";
import { browserTimezone } from "@dougbot/client/lib/routines";
import { focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import {
  ATLAS_ID,
  createFakeApi,
  type FakeState,
  GENERAL_ID,
  LODI_ID,
  ORG_ID,
  seedState,
  withRightHand,
} from "./fake-api";
import { pick } from "./new-agent-flow";
import { renderApp, screen, settle, showIn } from "./render";
// The team step's views load on their own (`TeamSource`'s lazy import): loaded here first, so a step shows them within
// its first rounds and the geometry capture never measures their placeholder.
import "@/pages/onboarding/TeamSourceBody";

/*
 * The onboarding (ADR 0162, four steps since docs/adr/doug-0042-onboarding-curto.md): what the workspace is for first
 * (ADR 0159), then the blue rail with Doug, its steps read from the workspace's own data: a company on one screen (its
 * name, what it does, its site or Instagram, its files), its team (the Doug team, confirmed or trimmed), the plan only
 * where the workspace waits for its first one, an AI for the team to think with, the people last; a personal
 * workspace's agents; and where the workspace opens after it. No brand step, no computer step.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  globalThis.fetch = realFetch;
  focusManager.setFocused(undefined);
});

const button = (name: string | RegExp) => screen().getByRole("button", { name });
const answer = (name: RegExp) => screen().getByRole("radio", { name });
const click = async (el: Element, rounds = 10) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};
/** The first question answered for a company or team: its name comes next. */
const forATeam = async () => {
  await click(answer(/Para meu time/), 4);
  await click(button("Continuar"), 4);
};
const type = async (label: string, value: string) => {
  await act(async () => fireEvent.change(screen().getByLabelText(label), { target: { value } }));
};
const calls = (state: FakeState, method: string) => state.calls.filter((c) => c.method === method);
const heading = () => document.querySelector(".onb__title")?.textContent;
const eyebrow = () => document.querySelector(".onb__eyebrow")?.textContent;
/** The plan step's card: its button shares the rail step's name, "Ligar o time". */
const planCard = () => document.querySelector(".onb__plan") as HTMLElement;
const GREETING = "Oi, eu sou o Doug. Monto o time com você.";
/** The company's step: its name, what it does, its site and files, on one screen. */
const COMPANY = "Conte sobre a sua empresa";
/** A company's team step: the Doug team, every agent checked. */
const WHO = "Quem entra no seu time?";
/** A personal workspace's team step: whether its agents come from another app. */
const ASK = "Você já tem agentes em outro app?";
/** The last step's heading while no AI is connected. */
const CONNECT = "Conecte uma IA para o seu time pensar";
/** The same, in a personal workspace (ADR 0159): no team there. */
const CONNECT_PERSONAL = "Conecte uma IA para os seus agentes pensarem";
/** A team's last step: inviting the people who work there (ADR 0162, amended 2026-11-11). */
const PEOPLE = "Quem trabalha com você?";
/** The geometry capture, where CI runs one (`check:geometry`). */
const snapshot = () => (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot?.();
/** A new workspace's zone and the person's own in it: this browser's, sent with the workspace. */
const zones = () => {
  const zone = browserTimezone();
  return { timezone: zone ?? "UTC", ...(zone ? { memberTimezone: zone } : {}) };
};

const draft = (name: string, handle: string, role: string, channel: string) => ({
  name,
  handle,
  role,
  line: `${name} cuida de ${role.toLowerCase()}.`,
  instructions: role,
  appearance: null,
  channel,
  routines: [],
  firstTask: null,
});
const TEMPLATES: TeamTemplate[] = [
  {
    id: "store",
    name: "Loja online",
    sub: "Pedidos, estoque e redes sociais",
    description: "Para uma loja que vende online.",
    team: {
      lead: "Um time para a loja.",
      agents: [
        draft("Iara", "iara", "Atendimento", "atendimento"),
        draft("Otto", "otto", "Pedidos", "pedidos"),
        draft("Lia", "lia", "Conteúdo", "conteudo"),
      ],
      newChannels: ["atendimento", "pedidos", "conteudo"],
      skills: [],
      weekly: null,
      approvals: "O que sai para os clientes espera a sua aprovação.",
      invite: [],
    },
  },
  {
    id: "clinic",
    name: "Clínica ou consultório",
    sub: "Agenda no WhatsApp",
    description: "Para uma clínica.",
    team: {
      lead: "Um time para a clínica.",
      agents: [draft("Nina", "nina", "Agenda", "agenda")],
      newChannels: ["agenda"],
      skills: [],
      weekly: null,
      approvals: "",
      invite: [],
    },
  },
];

/** A member of the Doug team's template (docs/adr/doug-0030-time-doug.md). */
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
/** The Doug team the company's team step shows: the right hand, and three agents to keep or take out. */
const DOUG: DougTeamTemplate = {
  id: "doug",
  name: "Time Doug",
  sub: "O time da casa",
  description: "O time inteiro da casa.",
  needsComputer: [],
  team: { lead: "O Time Doug.", agents: [], newChannels: [], skills: [], weekly: null, approvals: "", invite: [] },
  members: [
    member("doug", "DOUG", "Gerente da operação", { rightHand: true, channel: null }),
    member("iara", "Iara", "Atendimento"),
    member("otto", "Otto", "Pedidos"),
    member("lia", "Lia", "Conteúdo"),
  ],
};

/** Someone signed up with no workspace yet; `cloud`: the server bills, and a new workspace waits for its plan. */
const newcomer = (cloud: boolean) => {
  const state = seedState({ agents: [] });
  if (state.me) state.me.organizations = [];
  state.teamTemplates = TEMPLATES;
  state.dougTemplate = DOUG;
  if (cloud) {
    state.authConfig = { billingUrl: "https://billing.example.com" };
    state.newWorkspaceStanding = { state: "hold", reason: "payment" };
  }
  return state;
};
/** One being set up already, at whatever its data says; `step`: the furthest one the server keeps. */
const settingUp = (
  opts: { held?: boolean; context?: string; team?: boolean; step?: OnboardingStepId | string } = {},
) => {
  const state = withRightHand(seedState(opts.team ? {} : { agents: [] }));
  if (state.me)
    state.me.organizations = [
      {
        id: ORG_ID,
        name: "Ateliê Couto",
        role: "owner",
        // A step the onboarding no longer has (`context`, `import`, `brand`, `computer`) as an older server left it.
        onboarding: { step: (opts.step ?? "workspace") as OnboardingStepId, generalChannelId: GENERAL_ID },
        ...(opts.held ? { standing: { state: "hold" as const, reason: "payment" } } : {}),
      },
    ];
  if (opts.context) state.context = opts.context;
  state.teamTemplates = TEMPLATES;
  state.dougTemplate = DOUG;
  if (opts.held) state.authConfig = { billingUrl: "https://billing.example.com" };
  return state;
};
/** The billing service's public plan list; `null`: it can't be read. */
const plans = (list: unknown | null) => {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return list === null
      ? new Response("", { status: 404 })
      : new Response(JSON.stringify(list), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return asked;
};
const PLANS = {
  recommended: "team",
  plans: [
    { key: "personal", name: "Pessoal", price: "$29", period: "month" },
    { key: "team", name: "Equipe", price: "$49", period: "month" },
  ],
};

/**
 * No agent has an AI yet, whoever is made later (the fake's own answer is every agent ready): the last step asks for
 * one.
 */
const noAiYet = (state: FakeState) => {
  Object.defineProperty(state, "aiStatus", {
    configurable: true,
    get: () => ({ any: false, agents: state.agents.map((a) => ({ agentId: a.id, state: "no_ai" as const })) }),
  });
  return state;
};
/** An AI connected meanwhile (in the step's dialog, another tab, the phone): every agent ready again. */
const aiConnected = (state: FakeState) =>
  Object.defineProperty(state, "aiStatus", { configurable: true, writable: true, value: undefined });
/** A personal workspace's team step answered "I don't use any yet", then its button. */
const noneYet = async (go = "Seguir sem agentes") => {
  const none = screen().queryByRole("radio", { name: /Ainda não uso nenhum/ }) ?? button(/Ainda não uso nenhum/);
  await click(none, 4);
  await click(button(go), 14);
};
/** The company's step filled in: its name and what it does (a type tapped); Continuar not pressed. */
const company = async (name = "Ateliê Couto", business = "Loja online") => {
  await type("Nome", name);
  await click(button(business), 4);
};
/** Where the onboarding sends the person, with the arrival it asks for (the workspace drops it from the address). */
const landings = (router: Awaited<ReturnType<typeof renderApp>>["router"]) => {
  const seen: { path: string; arrival: string | undefined }[] = [];
  router.subscribe("onBeforeNavigate", (e) => {
    // Against the last path seen, not `pathChanged`: the router's resolved location can lag behind a navigation that
    // only drops the arrival from the address.
    if (e.toLocation.pathname === (seen.at(-1)?.path ?? e.fromLocation?.pathname)) return;
    const arrival = (e.toLocation.search as Record<string, unknown>).arrival;
    seen.push({ path: e.toLocation.pathname, arrival: arrival === undefined ? undefined : String(arrival) });
  });
  return seen;
};

/** Steps 1 and 2 as a person goes through them: the company ("Loja online"), then the Doug team made as it comes. */
async function throughTheTeam(state: FakeState) {
  const r = await renderApp("/onboarding", { api: createFakeApi(state) });
  const landed = landings(r.router);
  await settle(10);
  await forATeam();
  await company();
  await click(button("Continuar"), 16);
  await click(button("Criar o time"), 20);
  return { ...r, landed };
}

describe("the steps", () => {
  test("four steps; the company on one screen makes the workspace and says what it does, its site and its files", async () => {
    const state = newcomer(false);
    // A browser that never answered it: the language comes first, asked once (LanguageQuestion).
    localStorage.clear();
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    expect(screen().getByRole("radiogroup", { name: "Idioma" })).toBeTruthy();
    await click(button("Continuar"), 6);
    expect(document.querySelector(".onb__say")?.textContent).toContain("Eu sou o Doug.");
    await forATeam();
    expect(heading()).toBe(COMPANY);
    // The four steps the owner asked for, no more (docs/adr/doug-0042-onboarding-curto.md).
    expect(eyebrow()).toBe("Passo 1 de 4");
    expect([...document.querySelectorAll(".onb__step-name")].map((n) => n.textContent)).toEqual([
      "Sua empresa",
      "Seu time",
      "A IA",
      "Convide pessoas",
    ]);
    // A name and what it does are needed; the site and the files are not.
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(true);
    await type("Nome", "Ateliê Couto");
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(true);
    await click(button("Loja online"), 4);
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(false);
    await type("Site ou Instagram", "@ateliecouto");
    const pick = document.querySelector(".onb-company__files-box input[type='file']") as HTMLInputElement;
    await act(async () =>
      fireEvent.change(pick, { target: { files: [new File(["pdf"], "catalogo.pdf", { type: "application/pdf" })] } }),
    );
    await settle(2);
    expect(document.querySelector(".onb-company__files")?.textContent).toContain("catalogo.pdf");
    // Nothing is sent before Continuar.
    expect(calls(state, "artifacts.upload")).toEqual([]);
    await click(button("Continuar"), 16);
    expect(calls(state, "orgs.create")[0]?.args[0]).toEqual({ name: "Ateliê Couto", ...zones() });
    const orgId = state.me?.organizations[0]?.id;
    // The files to the Drive, then what it does, its site and the files' names as the context every agent reads.
    expect(calls(state, "artifacts.upload").map((c) => c.args[0])).toEqual([orgId]);
    expect(calls(state, "orgs.updateSettings").at(-1)?.args).toEqual([
      orgId,
      { context: "Loja online\nSite ou Instagram: @ateliecouto\nArquivos da empresa no Drive: catalogo.pdf" },
    ]);
    expect(calls(state, "orgs.saveOnboarding")).toEqual([]);
    // Its team: the Doug team made for it, every agent checked.
    expect(heading()).toBe(WHO);
    expect(eyebrow()).toBe("Passo 2 de 4");
    expect(document.querySelector(".onb__steps")?.textContent).toContain("Ateliê Couto");
  });

  test("going back to the company finds what was said, the site and the files; Continuar keeps them", async () => {
    const context = "Clínica ou consultório · Atendemos com hora marcada\nSite ou Instagram: clinica.com.br";
    const state = settingUp({ context });
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(14);
    expect(heading()).toBe(WHO);
    await click(button("Voltar"), 8);
    expect(heading()).toBe(COMPANY);
    expect((screen().getByLabelText("Nome") as HTMLInputElement).value).toBe("Ateliê Couto");
    expect(button("Clínica ou consultório").getAttribute("aria-pressed")).toBe("true");
    expect((screen().getByLabelText("Em uma frase") as HTMLTextAreaElement).value).toBe("Atendemos com hora marcada");
    expect((screen().getByLabelText("Site ou Instagram") as HTMLInputElement).value).toBe("clinica.com.br");
    await click(button("Continuar"), 14);
    expect(calls(state, "orgs.updateSettings").at(-1)?.args).toEqual([ORG_ID, { context }]);
    expect(heading()).toBe(WHO);
  });

  test("Outra coisa asks for the sentence", async () => {
    const state = newcomer(false);
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    await forATeam();
    await type("Nome", "Ateliê Couto");
    await click(button("Outra coisa"), 4);
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(true);
    await type("Em uma frase", "Roupas sob medida para noivas");
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(false);
  });

  test("the team: taking someone out makes the team without them; no brand and no computer step after it", async () => {
    const state = newcomer(false);
    const r = await renderApp("/onboarding", { api: createFakeApi(state) });
    const landed = landings(r.router);
    await settle(10);
    await forATeam();
    await company();
    await click(button("Continuar"), 16);
    expect(heading()).toBe(WHO);
    // No way to connect a computer here: it comes up when an agent needs one.
    expect(screen().queryByRole("button", { name: "Conectar computador" })).toBeNull();
    const otto = [...document.querySelectorAll(".onb-who__row")].find((row) => row.textContent?.includes("Otto"));
    await click(otto?.querySelector("button[role='checkbox']") as HTMLElement, 4);
    await click(button("Criar o time"), 20);
    expect(calls(state, "agents.applyTeamTemplate").map((c) => [c.args[1], c.args[3]])).toEqual([
      ["doug", ["doug", "iara", "lia"]],
    ]);
    // The server's AI there: on to inviting people, never a brand step.
    expect(heading()).toBe(PEOPLE);
    expect(eyebrow()).toBe("Passo 4 de 4");
    expect(document.querySelector(".onb__steps")?.textContent).toContain("Iara e Lia");
    await click(button("Pular"), 16);
    const orgId = state.me?.organizations[0]?.id;
    // Finished without asking to be held by the brand: the Doug asks for it in its conversation.
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([[orgId, { finished: true }]]);
    expect(r.router.state.location.pathname).toMatch(new RegExp(`^/org/${orgId}/c/`));
    expect(landed.at(-1)?.arrival).toBe("1");
    expect(calls(state, "orgs.brand")).toEqual([]);
  });

  test("no AI yet: the AI step connects one, Conectar depois goes on to inviting people, then #general", async () => {
    const state = noAiYet(newcomer(false));
    const { router, landed } = await throughTheTeam(state);
    const orgId = state.me?.organizations[0]?.id;
    expect(heading()).toBe(CONNECT);
    expect(eyebrow()).toBe("Passo 3 de 4");
    expect(document.querySelector(".onb__say")?.textContent).toBe(
      "Escolha a IA que você já usa e o time acorda. Depois, falta só chamar as pessoas.",
    );
    await click(button("Conectar depois"), 16);
    // Kept as left for later, so a reload resumes on the people step.
    expect(calls(state, "orgs.saveOnboarding").at(-1)?.args).toEqual([orgId, { step: "ai" }]);
    expect(heading()).toBe(PEOPLE);
    expect(document.querySelector(".onb__steps")?.textContent).toContain("Depois");
    await click(button("Pular"), 16);
    expect(calls(state, "orgs.saveOnboarding").at(-1)?.args).toEqual([orgId, { finished: true }]);
    expect(router.state.location.pathname).toMatch(new RegExp(`^/org/${orgId}/c/`));
    expect(landed.at(-1)?.arrival).toBe("beta");
  });

  test("back from the AI step: the team, whose Continuar comes back to it; nothing opens meanwhile", async () => {
    const state = noAiYet(settingUp({ context: "Loja online", team: true }));
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(heading()).toBe(CONNECT);
    await click(button("Voltar"), 8);
    expect(heading()).toBe("Seu time");
    expect(document.querySelector(".onb__say")?.textContent).toBe(
      "O time já está montado. Quando quiser, a gente segue.",
    );
    expect(router.state.location.pathname).toBe("/onboarding");
    await click(button("Continuar"), 8);
    expect(heading()).toBe(CONNECT);
    expect(calls(state, "orgs.saveOnboarding")).toEqual([]);
  });

  test("an AI connected meanwhile: its done screen stays, Continuar goes on to the people", async () => {
    const state = noAiYet(settingUp({ context: "Loja online", team: true }));
    const { router, services } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(heading()).toBe(CONNECT);
    aiConnected(state);
    await act(() => services.queryClient.invalidateQueries({ queryKey: keys.aiStatus(ORG_ID) }));
    await settle(10);
    expect(heading()).toBe("Pronto. O time da Ateliê Couto já pensa.");
    expect(eyebrow()).toBe("Passo 3 de 4");
    expect(router.state.location.pathname).toBe("/onboarding");
    await click(button("Continuar"), 12);
    expect(heading()).toBe(PEOPLE);
    expect(calls(state, "orgs.saveOnboarding")).toEqual([]);
  });

  test("the Doug team that fails a step says why, and the same button tries again", async () => {
    const state = settingUp({ context: "Loja online" });
    const api = createFakeApi(state);
    api.agents.applyTeamTemplate = async () => ({
      channelId: "dm",
      messageId: "m",
      state: "pending",
      error: { step: "channel", reason: "taken", target: "pedidos" } as never,
    });
    await renderApp("/onboarding", { api });
    await settle(12);
    await click(button("Criar o time"), 12);
    expect(document.querySelector(".onb__actions [role='alert']")).not.toBeNull();
    expect(heading()).toBe(WHO);
  });
});

describe("a workspace left on a step the onboarding no longer has (docs/adr/doug-0042-onboarding-curto.md)", () => {
  test("what it does, the old import, the brand or the computer: each resumes on the step that took its place", async () => {
    const cases: [Parameters<typeof settingUp>[0], string][] = [
      // Left on what it does: the company's step, its name already there.
      [{ step: "context" }, COMPANY],
      // Left on the old import, what it does said: its team.
      [{ step: "import", context: "Loja online" }, WHO],
      // Left on the brand, its team made: never a brand step; on to inviting people (the server's AI there).
      [{ step: "brand", context: "Loja online", team: true }, PEOPLE],
      // Left on the plan step once shown ("computer") and paid meanwhile: on to the people.
      [{ step: "computer", context: "Loja online", team: true }, PEOPLE],
    ];
    for (const [opts, title] of cases) {
      const state = settingUp(opts);
      await renderApp("/onboarding", { api: createFakeApi(state) });
      await settle(16);
      expect({ step: opts?.step, title: heading() }).toEqual({ step: opts?.step, title });
      expect(calls(state, "orgs.create")).toEqual([]);
      if (title === COMPANY) expect((screen().getByLabelText("Nome") as HTMLInputElement).value).toBe("Ateliê Couto");
      cleanup();
    }
  });

  test("a brand still waiting never holds it: Pular finishes it, and the brand is asked in the Doug's conversation", async () => {
    const state = settingUp({ step: "brand", context: "Loja online", team: true });
    const org = state.me?.organizations[0];
    if (org?.onboarding) org.onboarding = { ...org.onboarding, brandPending: true };
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(heading()).toBe(PEOPLE);
    await click(button("Pular"), 16);
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([[ORG_ID, { finished: true }]]);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${GENERAL_ID}`);
  });
});

describe("the plan step (DougBot Cloud)", () => {
  test("the team asleep, the plan with its price from the billing service, the link to that plan's Checkout", async () => {
    const state = newcomer(true);
    const asked = plans(PLANS);
    await throughTheTeam(state);
    expect(eyebrow()).toBe("Passo 3 de 5");
    expect(heading()).toBe("Ligue o time");
    const card = document.querySelector(".onb__plan") as HTMLElement;
    expect(card.textContent).toContain("Plano Equipe · $49 por mês");
    expect(card.querySelectorAll(".onb__plan-face")).toHaveLength(3);
    // What comes after it: connecting an AI.
    expect(card.textContent).toContain("Em seguida: conectar a sua IA.");
    expect(asked[0]).toBe("https://billing.example.com/plans.json?locale=pt-BR");
    const orgId = state.me?.organizations[0]?.id;
    // Nothing is finished while it waits for the plan: the step is only kept as shown, so once paid it stays.
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([[orgId, { step: "plan" }]]);
    await click(within(planCard()).getByRole("button", { name: "Ligar o time" }), 6);
    expect(calls(state, "orgs.billingLink").map((c) => c.args)).toEqual([[orgId, "onboarding", "team"]]);
    await click(button("Ver todos os planos"), 6);
    expect(calls(state, "orgs.billingLink").at(-1)?.args).toEqual([orgId, "onboarding"]);
  });

  test("back at the plan step from the billing page: it opens whole, its price there from its first frame", async () => {
    const state = settingUp({ context: "Loja online", team: true, held: true });
    let answer: (r: Response) => void = () => {};
    globalThis.fetch = (() =>
      new Promise<Response>((done) => {
        answer = done;
      })) as unknown as typeof fetch;
    await renderApp(`/org/${ORG_ID}/onboarding`, { api: createFakeApi(state) });
    await settle(14);
    // The billing service's plan list still on its way: no step yet, rather than one whose price line would change.
    expect(planCard()).toBeNull();
    const list = new Response(JSON.stringify(PLANS), { status: 200, headers: { "content-type": "application/json" } });
    await act(async () => answer(list));
    await settle(10);
    expect(document.querySelector(".onb__plan-price")?.textContent).toContain("Plano Equipe · $49 por mês");
    // Why it costs, behind an ⓘ on the price: one's own server is free.
    const why = within(document.querySelector(".onb__plan-price") as HTMLElement).getByRole("button", {
      name: "Por que pago?",
    });
    expect(document.getElementById(why.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "Rodar no seu servidor é grátis.",
    );
  });

  test("with no plan data, the plan is named generically and both ways open the billing page", async () => {
    const state = newcomer(true);
    plans(null);
    await throughTheTeam(state);
    expect(document.querySelector(".onb__plan-price")?.textContent).toContain("Um plano do DougBot");
    expect(screen().queryByRole("button", { name: "Ver todos os planos" })).toBeNull();
    await click(within(planCard()).getByRole("button", { name: "Ligar o time" }), 6);
    expect(calls(state, "orgs.billingLink").map((c) => c.args.length)).toEqual([2]);
  });

  test("Ligar depois e só conhecer o workspace finishes it and opens Doug's DM, with the beta notice alone", async () => {
    const state = newcomer(true);
    plans(PLANS);
    const { router, landed } = await throughTheTeam(state);
    const orgId = state.me?.organizations[0]?.id;
    await click(button("Ligar depois e só conhecer o workspace"), 16);
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([
      [orgId, { step: "plan" }],
      [orgId, { finished: true }],
    ]);
    // Its card there leads with the plan: no Connect an AI on a workspace that waits for it.
    expect(router.state.location.pathname).toBe(`/org/${orgId}/dm/agent/${LODI_ID}`);
    expect(landed.at(-1)?.arrival).toBe("beta");
  });
});

describe("a workspace being set up resumes from its data", () => {
  test("at its company, at its team, at its plan; never a second workspace", async () => {
    for (const [opts, title, saved] of [
      [{}, COMPANY, []],
      [{ context: "Loja online" }, WHO, []],
      [{ context: "Loja online", team: true, held: true }, "Ligue o time", [[ORG_ID, { step: "plan" }]]],
    ] as const) {
      const state = settingUp(opts);
      plans(PLANS);
      await renderApp("/onboarding", { api: createFakeApi(state) });
      await settle(14);
      expect(heading()).toBe(title);
      expect(calls(state, "orgs.create")).toEqual([]);
      expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual<typeof saved>(saved);
      cleanup();
    }
  });

  test("a step answered in another tab meanwhile: this one moves on when it comes back, never a second team", async () => {
    const state = settingUp({ context: "Loja online", held: true });
    plans(PLANS);
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(14);
    expect(heading()).toBe(WHO);
    // The other tab made the team.
    state.agents.push(...seedState().agents);
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle(14);
    expect(heading()).toBe("Ligue o time");
    expect(calls(state, "agents.applyTeamTemplate")).toEqual([]);
  });

  test("a read that fails, or a workspace that won't open, says so with a way on, never a sky that waits", async () => {
    const broke = () => new ApiError(500, "internal", "Something broke");
    const state = settingUp({ context: "Loja online" });
    const api = createFakeApi(state);
    const read = api.orgs.settings;
    let fails = 1;
    api.orgs.settings = async (orgId) => {
      if (fails-- > 0) throw broke();
      return read(orgId);
    };
    await renderApp("/onboarding", { api });
    await settle(14);
    await click(button("Tentar de novo"), 14);
    expect(heading()).toBe(WHO);
    cleanup();

    // Its people invited already ("team"): nothing left to answer, it opens by itself.
    const ready = settingUp({ context: "Loja online", team: true, step: "team" });
    const opening = createFakeApi(ready);
    const finish = opening.orgs.saveOnboarding;
    let refusals = 1;
    opening.orgs.saveOnboarding = async (orgId, input) => {
      if (refusals-- > 0) throw broke();
      return finish(orgId, input);
    };
    const { router } = await renderApp("/onboarding", { api: opening });
    await settle(16);
    expect(router.state.location.pathname).toBe("/onboarding");
    await click(button("Tentar de novo"), 16);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${GENERAL_ID}`);
  });

  test("its team thinking, it resumes on inviting people; invited already, it opens in #general", async () => {
    const state = settingUp({ context: "Loja online", team: true });
    const first = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(first.router.state.location.pathname).toBe("/onboarding");
    expect(heading()).toBe(PEOPLE);
    cleanup();
    // The AI left for later ("ai"): the people step too, never the AI step again.
    const later = noAiYet(settingUp({ context: "Loja online", team: true, step: "ai" }));
    await renderApp("/onboarding", { api: createFakeApi(later) });
    await settle(16);
    expect(heading()).toBe(PEOPLE);
    cleanup();
    const invited = settingUp({ context: "Loja online", team: true, step: "team" });
    const { router } = await renderApp("/onboarding", { api: createFakeApi(invited) });
    await settle(16);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${GENERAL_ID}`);
  });

  test("back from paying: the payment received, then the AI step once the hold lifts; back without: the plan", async () => {
    const paid = noAiYet(settingUp({ context: "Loja online", team: true, held: true }));
    plans(PLANS);
    const { router } = await renderApp(`/org/${ORG_ID}/onboarding?paid=1`, { api: createFakeApi(paid) });
    await settle(14);
    expect(router.state.location.pathname).toBe("/onboarding");
    expect(heading()).toBe("Ligue o time");
    expect(within(planCard()).getByRole("status").textContent).toContain("Pagamento recebido");
    expect(within(planCard()).queryByRole("button", { name: "Ligar o time" })).toBeNull();
    // Nothing finished: the step only kept as shown.
    expect(calls(paid, "orgs.saveOnboarding").map((c) => c.args)).toEqual([[ORG_ID, { step: "plan" }]]);
    // The billing service lifts the hold; `/me` says so when asked again.
    const org = paid.me?.organizations[0];
    if (org) delete org.standing;
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle(16);
    expect(heading()).toBe(CONNECT);
    // The plan stays on the rail, on, and is never asked again.
    expect(document.querySelector(".onb__steps")?.textContent).toContain("Ligado");
    const rail = [...document.querySelectorAll<HTMLButtonElement>(".onb__step")];
    expect(rail.find((b) => b.textContent?.includes("Ligar o time"))?.disabled).toBe(true);
    expect(calls(paid, "orgs.saveOnboarding").map((c) => c.args)).toEqual([[ORG_ID, { step: "plan" }]]);
    cleanup();

    const back = settingUp({ context: "Loja online", team: true, held: true });
    plans(PLANS);
    await renderApp(`/org/${ORG_ID}/onboarding`, { api: createFakeApi(back) });
    await settle(14);
    expect(heading()).toBe("Ligue o time");
    expect(calls(back, "orgs.saveOnboarding").map((c) => c.args)).toEqual([[ORG_ID, { step: "plan" }]]);
    cleanup();

    // Back without paying to one set up meanwhile in another tab: it opens as it is, never a new workspace's step 1.
    const meanwhile = settingUp({ context: "Loja online", team: true, held: true });
    const setUp = meanwhile.me?.organizations[0];
    if (setUp) delete setUp.onboarding;
    const again = await renderApp(`/org/${ORG_ID}/onboarding`, { api: createFakeApi(meanwhile) });
    await settle(14);
    expect(again.router.state.location.pathname.startsWith(`/org/${ORG_ID}/`)).toBe(true);
    expect(document.querySelector(".onb")).toBeNull();
  });

  test("asked to delete the workspace being set up: its dialog, and nothing is finished", async () => {
    const state = settingUp();
    await renderApp("/onboarding?delete=1", { api: createFakeApi(state) });
    await settle(10);
    expect(screen().getByRole("dialog")).toBeTruthy();
    expect(calls(state, "orgs.saveOnboarding")).toEqual([]);
  });
});

describe("inviting people, a team's last step (ADR 0162, amended 2026-11-11)", () => {
  test("the addresses as chips, each with its role, sent by the step's button; the workspace opens in #general", async () => {
    const state = settingUp({ context: "Loja online", team: true });
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    const landed = landings(router);
    await settle(16);
    expect(heading()).toBe(PEOPLE);
    expect(eyebrow()).toBe("Passo 4 de 4");
    expect(document.querySelector(".onb__lead")?.textContent).toBe(
      "Convide as pessoas do time. Cada uma recebe um e-mail para entrar.",
    );
    expect(document.querySelector(".onb__say")?.textContent).toBe(
      "Agora as pessoas. Me passa os e-mails que eu mando os convites.",
    );
    expect(document.querySelector(".onb__steps")?.textContent).toContain("Convide pessoas");
    // Nothing typed: the button waits, and the way past the step is under it.
    expect((button("Enviar convites") as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector(".onb__actions .onb__skip")?.textContent).toBe("Pular");
    const field = screen().getByLabelText("E-mails");
    await act(async () => fireEvent.change(field, { target: { value: "bia@example.com, caio@example.com" } }));
    await act(async () => fireEvent.keyDown(field, { key: "Enter" }));
    await settle(4);
    await pick(screen().getByRole("combobox", { name: "Cargo de caio@example.com" }), "Admin");
    await click(button("Convidar 2 pessoas"), 20);
    expect(calls(state, "orgs.inviteMany").map((c) => c.args[1])).toEqual([
      {
        invites: [
          { email: "bia@example.com", roleIds: [] },
          { email: "caio@example.com", roleIds: ["role-admin"] },
        ],
      },
    ]);
    // Kept as invited, then finished.
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([
      [ORG_ID, { step: "team" }],
      [ORG_ID, { finished: true }],
    ]);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${GENERAL_ID}`);
    // The team thought before the AI step could show: the arrival as ever.
    expect(landed.at(-1)?.arrival).toBe("1");
  });

  test("Pular opens the workspace with no invitation; an address already in is said and left out", async () => {
    const state = settingUp({ context: "Loja online", team: true });
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    const field = screen().getByLabelText("E-mails");
    await act(async () => fireEvent.change(field, { target: { value: state.me?.user.email ?? "" } }));
    await act(async () => fireEvent.keyDown(field, { key: "Enter" }));
    await settle(2);
    expect(document.querySelector(".email-chip")?.textContent).toContain("já está na Ateliê Couto");
    expect((button("Enviar convites") as HTMLButtonElement).disabled).toBe(true);
    await click(button("Pular"), 16);
    expect(calls(state, "orgs.inviteMany")).toEqual([]);
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([[ORG_ID, { finished: true }]]);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${GENERAL_ID}`);
  });

  test("a server that sends no email: the workspace's link, and Entrar no workspace", async () => {
    const state = settingUp({ context: "Loja online", team: true });
    state.authConfig = { passwordReset: false };
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(heading()).toBe(PEOPLE);
    expect(document.querySelector(".onb__lead")?.textContent).toBe(
      "Quem abrir pede para entrar. Eu te mostro cada pedido, e você aprova.",
    );
    expect(screen().queryByLabelText("E-mails")).toBeNull();
    // The link to copy and until when it works: renewing or turning it off is for Members, once the workspace opens.
    await click(button("Criar link"), 8);
    const link = document.querySelector(".onb__body .invite-link") as HTMLElement;
    expect(within(link).getByRole("button", { name: "Copiar link" })).toBeTruthy();
    expect(link.querySelector(".invite-link__foot")?.textContent).toMatch(/^Vale até \d+ \S+$/);
    expect(within(link).queryByRole("button", { name: "Renovar" })).toBeNull();
    expect(within(link).queryByRole("button", { name: "Desativar" })).toBeNull();
    await click(button("Entrar no workspace"), 16);
    expect(calls(state, "orgs.inviteMany")).toEqual([]);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${GENERAL_ID}`);
  });
});

describe("the name step's other cases", () => {
  test("waiting for its plan elsewhere: said in place, with the way to that plan", async () => {
    const state = newcomer(true);
    const api = createFakeApi(state);
    api.orgs.create = async () => {
      throw new ApiError(403, "org.create_unpaid", "Waiting", { orgId: ORG_ID });
    };
    await renderApp("/onboarding", { api });
    await settle(10);
    await forATeam();
    await company("Outra loja");
    await click(button("Continuar"), 10);
    expect(document.querySelector(".onb__status")?.textContent).toBeTruthy();
    expect(document.querySelector(".onb__answer .row button")).not.toBeNull();
  });

  test("back on the name after another visit: the workspace's own zone and name, the zone kept unless changed", async () => {
    const state = settingUp({ context: "Loja online" });
    const api = createFakeApi(state);
    const read = api.orgs.settings;
    api.orgs.settings = async (orgId) => ({ ...(await read(orgId)), timezone: "Asia/Tokyo" });
    await renderApp("/onboarding", { api });
    await settle(14);
    await click(document.querySelectorAll(".onb__step")[0] as HTMLElement, 8);
    expect(document.querySelector(".onb__help")?.textContent).toContain("Tóquio");
    expect((screen().getByLabelText("Nome") as HTMLInputElement).value).toBe("Ateliê Couto");
    // The field clears like any other, and an empty name goes nowhere.
    await type("Nome", "");
    expect((screen().getByLabelText("Nome") as HTMLInputElement).value).toBe("");
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(true);
    await type("Nome", "Ateliê Couto e Filhas");
    await click(button("Continuar"), 14);
    expect(calls(state, "orgs.updateSettings").at(-2)?.args).toEqual([ORG_ID, { name: "Ateliê Couto e Filhas" }]);
    expect(calls(state, "orgs.updateSettings").at(-1)?.args).toEqual([ORG_ID, { context: "Loja online" }]);
  });

  test("invite-only: the step says so and Continuar stays off", async () => {
    const state = newcomer(false);
    if (state.me) state.me.user = { ...state.me.user, canCreateWorkspace: false };
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    await click(answer(/Para meu time/), 4);
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector(".onb__note")?.textContent).toBeTruthy();
  });
});

describe("for me (ADR 0159)", () => {
  test("no name nor business to ask: its agents, its plan, and the plan left for later opens Doug's DM", async () => {
    const state = newcomer(true);
    plans(PLANS);
    const api = createFakeApi(state);
    // A new workspace has no routines yet: its right hand has no first job to show on the plan step.
    api.routines = { ...api.routines, list: async () => [] };
    const { router } = await renderApp("/onboarding", { api });
    const landed = landings(router);
    await settle(10);
    expect(heading()).toBe("Para que você vai usar o DougBot?");
    expect((button("Continuar") as HTMLButtonElement).disabled).toBe(true);
    // "For me", not "For my team", whose words start the same in Portuguese.
    await click(answer(/^Para mim(?!ha)/), 4);
    expect(screen().queryByLabelText("Nome")).toBeNull();
    // Its whole path on the rail at once: what it is for, its agents, the plan, an AI.
    expect(document.querySelectorAll(".onb__step")).toHaveLength(4);
    await click(button("Continuar"), 16);
    expect(calls(state, "orgs.create")[0]?.args[0]).toEqual({ name: "Pessoal", mode: "personal", ...zones() });
    const orgId = state.me?.organizations.at(-1)?.id;
    // Whether its agents come from another app, never a team template.
    expect(heading()).toBe(ASK);
    expect(calls(state, "orgs.saveOnboarding")).toEqual([]);
    // Its "I don't use any yet" already goes on with no agents: no "Skip this step" beside it.
    expect(screen().queryByRole("button", { name: "Pular esta etapa" })).toBeNull();
    // Its "I don't use any yet" goes on with no agents at once: never how a team starts.
    await noneYet("Seguir sem agentes");
    expect(heading()).toBe("Ligue os seus agentes");
    // Its agents step answered with none: they come later.
    expect(document.querySelector(".onb__steps")?.textContent).toContain("Depois");
    // Its right hand alone, asleep until the plan, said as what it is (it has no role), and the button in its words.
    expect(planCard().querySelectorAll(".onb__plan-face")).toHaveLength(1);
    expect(planCard().querySelector(".onb__plan-week")?.textContent).toBe("Doug · CEO · braço direito");
    expect(within(planCard()).getByRole("button", { name: "Ligar os agentes" })).toBeTruthy();
    expect(within(planCard()).queryByRole("button", { name: "Ligar o time" })).toBeNull();
    await click(button("Ligar depois e só conhecer o workspace"), 16);
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([
      [orgId, { step: "agents" }],
      [orgId, { step: "plan" }],
      [orgId, { finished: true }],
    ]);
    expect(router.state.location.pathname).toBe(`/org/${orgId}/dm/agent/${LODI_ID}`);
    expect(landed.at(-1)?.arrival).toBe("beta");
    expect(calls(state, "agents.applyTeamTemplate")).toEqual([]);
  });

  test("self-hosted with no AI yet: the AI step for its right hand, and Conectar depois opens Doug's DM", async () => {
    const state = noAiYet(newcomer(false));
    const { router } = await renderApp("/onboarding", { api: createFakeApi(state) });
    const landed = landings(router);
    await settle(10);
    await click(answer(/^Para mim(?!ha)/), 4);
    // Its agents, then an AI: no people to invite here.
    expect(document.querySelectorAll(".onb__step")).toHaveLength(3);
    expect(document.querySelector(".onb__steps")?.textContent).not.toContain("Convide pessoas");
    await click(button("Continuar"), 16);
    await noneYet("Seguir sem agentes");
    expect(heading()).toBe(CONNECT_PERSONAL);
    expect(eyebrow()).toBe("Passo 3 de 3");
    await click(button("Conectar depois"), 16);
    const orgId = state.me?.organizations.at(-1)?.id;
    expect(calls(state, "orgs.saveOnboarding").map((c) => c.args)).toEqual([
      [orgId, { step: "agents" }],
      [orgId, { finished: true }],
    ]);
    expect(router.state.location.pathname).toBe(`/org/${orgId}/dm/agent/${LODI_ID}`);
    expect(landed.at(-1)?.arrival).toBe("beta");
  });

  test("back from the name, the question again; the answer can change", async () => {
    const state = newcomer(false);
    await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(10);
    await forATeam();
    expect(screen().getByLabelText("Nome")).toBeTruthy();
    await click(button("Voltar"), 4);
    expect(answer(/Para meu time/).getAttribute("aria-checked")).toBe("true");
    expect(calls(state, "orgs.create")).toEqual([]);
  });
});

/** Every call the app makes, reads too, in order, as "orgs.create". */
function recorded(api: ApiClient) {
  const log: string[] = [];
  const wrap = <T extends object>(target: T, path: string): T =>
    new Proxy(target, {
      get(obj, key, receiver) {
        const value = Reflect.get(obj, key, receiver);
        const name = path ? `${path}.${String(key)}` : String(key);
        if (typeof value === "function")
          return (...args: unknown[]) => {
            log.push(name);
            return value.apply(obj, args);
          };
        return value && typeof value === "object" ? wrap(value, name) : value;
      },
    });
  return { api: wrap(api, ""), log };
}

/**
 * How long "Abrindo seu workspace" waits is its calls one after another: each is a round trip to the server (#1).
 */
describe("opening a new workspace, in round trips", () => {
  test("For me: one call makes it with both zones, one finishes it and opens Doug's DM, nobody asked again", async () => {
    const state = noAiYet(newcomer(false));
    const { api, log } = recorded(createFakeApi(state));
    const { router } = await renderApp("/onboarding", { api });
    await settle(10);
    await click(answer(/^Para mim(?!ha)/), 4);
    log.length = 0;
    await click(button("Continuar"), 16);
    expect(heading()).toBe(ASK);
    expect(log[0]).toBe("orgs.create");
    // Its zones went with it and the answers said who the person is: none of them is asked on its own.
    expect(log.filter((c) => ["account.me", "orgs.updateSettings", "orgs.updateMe"].includes(c))).toEqual([]);
    await noneYet("Seguir sem agentes");
    expect(heading()).toBe(CONNECT_PERSONAL);
    log.length = 0;
    const off = router.subscribe("onBeforeNavigate", (e) => {
      if (e.pathChanged) log.push(`→ ${e.toLocation.pathname}`);
    });
    await click(button("Conectar depois"), 16);
    off();
    const orgId = state.me?.organizations.at(-1)?.id;
    const before = log.slice(0, log.findIndex((c) => c.startsWith("→")) + 1);
    // One call finishes it, and its answer says where it opens.
    expect(before.slice(-2)).toEqual(["orgs.saveOnboarding", `→ /org/${orgId}/dm/agent/${LODI_ID}`]);
    expect(before.filter((c) => c === "account.me")).toEqual([]);
    expect(state.me?.organizations.at(-1)?.onboarding).toBeUndefined();
  });

  test("a logo picked first: the workspace, its logo, then who the person is asked again, for the logo", async () => {
    const state = newcomer(false);
    const { api, log } = recorded(createFakeApi(state));
    await renderApp("/onboarding", { api });
    await settle(10);
    await forATeam();
    await click(button("Escolher o logo"), 4);
    const dialog = screen().getByRole("dialog", { name: "Logo do workspace" });
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () =>
      fireEvent.change(input, { target: { files: [new File(["png-bytes"], "logo.png", { type: "image/png" })] } }),
    );
    await settle(3);
    await click(screen().getByRole("button", { name: "Salvar" }), 6);
    await company();
    log.length = 0;
    await click(button("Continuar"), 14);
    expect(log.slice(0, 6)).toEqual([
      "orgs.create",
      "orgs.setLogo",
      "orgs.updateSettings",
      "orgs.settings",
      "agents.list",
      "account.me",
    ]);
    expect(heading()).toBe(WHO);
  });

  test("a conversation opened for the first time shows from its own answer, no list read again for it", async () => {
    const state = seedState();
    const { api, log } = recorded(createFakeApi(state));
    const { services } = await renderApp(`/org/${ORG_ID}/dm/agent/${ATLAS_ID}`, { api });
    await settle(10);
    expect(screen().getByRole("heading", { level: 1, name: /Atlas/ })).toBeTruthy();
    expect(log.filter((c) => c === "dms.open")).toHaveLength(1);
    expect(log.filter((c) => c === "dms.list")).toHaveLength(1);
    expect(log.filter((c) => c === "chat.channels")).toHaveLength(1);
    // In the DM list all the same, where the header's search finds it.
    const dms = services.queryClient.getQueryData<DirectMessage[]>(keys.dms(ORG_ID)) ?? [];
    expect(dms.some((d) => d.with.id === ATLAS_ID)).toBe(true);
  });
});

describe("the worst case, measured by CI's geometry in German and Russian too", () => {
  test("a long unbroken name, a long first name, a long sentence, a long plan and price, every rail answer filled", async () => {
    const state = settingUp({ held: true, team: true, context: "Vendemos cerâmica feita à mão. ".repeat(16).trim() });
    const org = state.me?.organizations[0];
    if (org) org.name = "Cerâmicas Pneumoultramicroscopicossilicovulcanoconióticas Artesanais Ltda";
    if (state.me) state.me.user = { ...state.me.user, name: "Maximiliana Bartolomeu Constantinopla de Albuquerque" };
    plans({
      recommended: "team",
      plans: [{ key: "team", name: "Equipe Profissional Ilimitada Plus", price: "US$ 49,00 + impostos" }],
    });
    const { services } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(14);
    expect(heading()).toBe("Ligue o time");
    expect(document.querySelector(".onb__plan-price")?.textContent).toContain("Equipe Profissional Ilimitada Plus");
    for (const lang of ["de", "ru"] as const) {
      await showIn(services, lang);
      for (const step of [0, 1]) {
        await click(document.querySelectorAll(".onb__step")[step] as HTMLElement, 8);
        snapshot();
      }
    }
  });

  test("the company, the team, the AI step and its done screen, with the same long names", async () => {
    const LONG = "Cerâmicas Pneumoultramicroscopicossilicovulcanoconióticas Artesanais Ltda";
    const long = (state: FakeState) => {
      const org = state.me?.organizations[0];
      if (org) org.name = LONG;
      if (state.me) state.me.user = { ...state.me.user, name: "Maximiliana Bartolomeu Constantinopla de Albuquerque" };
      return state;
    };
    const context = "Vendemos cerâmica feita à mão. ".repeat(16).trim();
    const asking = await renderApp("/onboarding", { api: createFakeApi(long(settingUp({ context }))) });
    await settle(14);
    expect(heading()).toBe(WHO);
    for (const lang of ["de", "ru"] as const) {
      await showIn(asking.services, lang);
      snapshot();
      // The company's step, gone back to, with every field long.
      await click(document.querySelectorAll(".onb__step")[0] as HTMLElement, 8);
      snapshot();
      await click(document.querySelectorAll(".onb__step")[1] as HTMLElement, 8);
    }
    cleanup();

    const state = noAiYet(long(settingUp({ context, team: true })));
    const { services } = await renderApp("/onboarding", { api: createFakeApi(state) });
    await settle(16);
    expect(heading()).toBe(CONNECT);
    for (const lang of ["de", "ru"] as const) {
      await showIn(services, lang);
      snapshot();
    }
    aiConnected(state);
    await act(() => services.queryClient.invalidateQueries({ queryKey: keys.aiStatus(ORG_ID) }));
    await settle(10);
    expect(heading()).toContain(LONG);
    for (const lang of ["de", "ru"] as const) {
      await showIn(services, lang);
      snapshot();
    }
  });
});

describe("the top of Doug's DM without its checklist", () => {
  test("with a team and an AI: the greeting and the way to build the team again, no card", async () => {
    const state = withRightHand(seedState());
    await renderApp(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, { api: createFakeApi(state) });
    await settle(10);
    expect(document.body.textContent).toContain(GREETING);
    expect(document.querySelector(".setup-cl")).toBeNull();
    expect(button("Montar o time")).toBeTruthy();
  });
});
