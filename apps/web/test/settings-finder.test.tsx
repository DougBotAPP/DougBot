import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, JevKey, OrgSummary, ServerTelemetry } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { DEFAULT_PROACTIVITY, type ProactivityView } from "@dougbot/ui/proactivity";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { settingPlace } from "../src/components/settings/setting-landing";
import { SETTINGS, type SettingId, type SettingsFacts, settingsIndex } from "../src/pages/settings-index";
import { SETTINGS_SECTIONS } from "../src/pages/settings-sections";
import { createFakeApi, meAsAdmin, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { createI18n } from "./i18n";
import { renderApp, screen, settle } from "./render";

/* "Buscar configuração" (issue #921): the search over the settings' list, what it finds, for whom, and where each
   result leads. The index is held to the real screens: a setting that moved, was renamed or left fails here. */

afterEach(() => cleanup());

type State = ReturnType<typeof seedState>;
const orgOf = (state: State) => {
  const org = state.me?.organizations[0];
  if (!org) throw new Error("no workspace in the seed");
  return org;
};

const SERVER = {
  cloud: false,
  termsUrl: "https://acme.test/termos",
  privacyUrl: "https://acme.test/privacidade",
} as const;

/** The server answers that put every card on screen: the installation's owner, paying per use. */
const EVERYTHING: SettingsFacts = {
  telemetry: true,
  keys: true,
  usesApi: true,
  houseAi: true,
  fixedIp: true,
  jev: true,
  projectManagement: true,
};
function withEverything(state: State): ApiClient {
  state.telemetry = { enabled: true, envOff: false, report: { install: "docker" } } as unknown as ServerTelemetry;
  state.jev = {
    source: "settings",
    via: "typesafe",
    hint: "9f2c",
    state: "ok",
    month: { decisions: 3, costUsd: 0 },
    trial: null,
    trialOffered: false,
    wallet: false,
  } satisfies JevKey;
  const api = createFakeApi(state);
  api.houseAi.get = async () => ({
    available: true,
    on: true,
    monthlyCredits: null,
    spentThisMonth: 0,
    balance: 10,
    state: "ready" as never,
    editable: true,
  });
  api.fixedIp.get = async () => ({
    available: true,
    on: false,
    status: "off",
    monthlyCredits: 10,
    renewsAt: null,
    country: "BR",
    editable: true,
  });
  return api;
}

/** Two answers the fake server leaves out: my proactivity, and the caps an administrator edits (`usage-caps.ts`). */
function answerAsTheServer(api: ApiClient, org: OrgSummary) {
  const view: ProactivityView = {
    prefs: DEFAULT_PROACTIVITY,
    items: [],
    stats: { sent: 0, accepted: 0, dismissed: 0, ignored: 0, snoozed: 0, costUsd: 0 },
  };
  api.proactivity = { get: async () => view, update: async () => view, act: async () => view };
  const caps = api.orgs.usageCaps;
  api.orgs.usageCaps = async (orgId) => ({
    ...(await caps(orgId)),
    canEdit: can(org, "configure") && can(org, "view_usage"),
  });
}

type Case = { who: string; state: () => State; facts?: SettingsFacts; api?: (state: State) => ApiClient };
const team = (prefs = {}) => withPrefs(seedState({ authConfig: SERVER }), prefs);
const withPrefs = (state: State, prefs: object) => {
  withChatPrefs(state, prefs);
  return state;
};
const as = (state: State, change: (state: State) => void) => {
  change(state);
  return state;
};
const personal = (state: State) => {
  orgOf(state).mode = "personal";
};
const alone = (state: State) => {
  personal(state);
  state.members = state.members.filter((m) => m.userId === state.me?.user.id);
};
const member = (state: State) => {
  orgOf(state).role = "member";
};
const CASES: Case[] = [
  {
    who: "the owner of a team, everything on, without Modo técnico",
    state: () => team({ simpleMode: true }),
    facts: EVERYTHING,
    api: withEverything,
  },
  { who: "the owner of a team with Modo técnico", state: () => team({ advanced: true }) },
  { who: "an administrator", state: () => as(team(), meAsAdmin) },
  { who: "a member", state: () => as(team(), member) },
  { who: "the owner of a personal workspace with a family member", state: () => as(team(), personal) },
  { who: "a person alone in a personal workspace", state: () => as(team(), alone) },
];

/** The index as the page makes it for this person, from the very workspace the fake server sends. */
async function indexFor(c: Case) {
  const state = c.state();
  const api = c.api ? c.api(state) : createFakeApi(state);
  const me = await api.account.me();
  const org = me?.organizations[0];
  if (!me || !org) throw new Error("no workspace");
  const server = await api.account.authConfig();
  const others = state.members.length - 1;
  const i18n = createI18n("pt-BR");
  const index = settingsIndex({
    t: i18n.t,
    i18n,
    org,
    server,
    others,
    hasPassword: me.user.hasPassword,
    facts: c.facts,
  });
  return { api, state, org, server, index };
}

describe("every result is on the real screen", () => {
  const seen = new Set<string>();
  for (const c of CASES)
    test(`for ${c.who}`, async () => {
      const { api, org, index } = await indexFor(c);
      answerAsTheServer(api, org);
      const pages = new Map<string, typeof index>();
      for (const place of index)
        pages.set(`${place.section}?${place.tab ?? ""}`, [
          ...(pages.get(`${place.section}?${place.tab ?? ""}`) ?? []),
          place,
        ]);
      const lost: string[] = [];
      for (const places of pages.values()) {
        const { section, tab } = places[0] as (typeof index)[number];
        const { router } = await renderApp(`/org/${ORG_ID}/settings/${section}${tab ? `?tab=${tab}` : ""}`, { api });
        await settle(8);
        const body = document.querySelector<HTMLElement>(".settings__body");
        expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/${section}`);
        expect(body?.querySelector(".settings__frozen")).toBeNull();
        // A section their role doesn't open says so over another one.
        expect(body?.textContent).not.toContain("não abre para você");
        // Modo técnico is folded until asked for: the landing opens it, held below.
        const fold = body?.querySelector<HTMLButtonElement>('button[aria-expanded="false"].vd-menu__row');
        if (section === "start" && fold) await act(async () => fireEvent.click(fold));
        for (const place of places) {
          if (!place.setting) continue;
          seen.add(place.setting);
          const at = body && settingPlace(body, SETTINGS[place.setting].anchor);
          if (!at) lost.push(`${place.key}: no anchor ${SETTINGS[place.setting].anchor}`);
          else if (!at.textContent?.includes(place.title))
            lost.push(`${place.key}: "${place.title}" isn't what the screen says`);
        }
        cleanup();
      }
      expect(lost).toEqual([]);
    }, 60_000);

  test("and every setting was looked for", () => {
    // The desktop app's own row, which a browser never draws.
    const elsewhere = ["menuLook"];
    expect(Object.keys(SETTINGS).filter((id) => !seen.has(id) && !elsewhere.includes(id))).toEqual([]);
  });
});

describe("nobody is led where they can't go", () => {
  for (const c of CASES)
    test(`for ${c.who}`, async () => {
      const { index, org, server } = await indexFor(c);
      const open = SETTINGS_SECTIONS.filter((s) => s.allowed(org, server)).map((s) => s.id);
      expect([...new Set(index.map((p) => p.section))].sort()).toEqual([...open].sort());
    });

  test("a member finds neither the workspace's name nor its deletion, an owner both", async () => {
    const keys = async (c: Case) => (await indexFor(c)).index.map((p) => p.setting);
    const [owner, , , plain] = CASES as [Case, Case, Case, Case];
    expect(await keys(owner)).toEqual(expect.arrayContaining(["orgName", "deleteOrg", "usageCaps"] as SettingId[]));
    for (const id of ["orgName", "deleteOrg", "usageCaps", "gifs"])
      expect(await keys(plain)).not.toContain(id as never);
  });
});

test("the other words belong to a section or a setting that exists", () => {
  const terms = createI18n("en").t("settingsFinder.terms", { returnObjects: true }) as unknown as object;
  const ids = new Set<string>([...SETTINGS_SECTIONS.map((s) => s.id), ...Object.keys(SETTINGS)]);
  expect(Object.keys(terms).filter((id) => !ids.has(id))).toEqual([]);
  expect([...ids].filter((id) => !(id in terms))).toEqual([]);
});

/* On screen. */
const field = () => screen().getByRole("combobox", { name: "Buscar configuração" }) as HTMLInputElement;
const type = async (value: string) => {
  await act(async () => fireEvent.change(field(), { target: { value } }));
  await settle(4);
};
const key = async (name: string) => {
  await act(async () => fireEvent.keyDown(field(), { key: name }));
  await settle(6);
};
const options = () => screen().queryAllByRole("option");
const found = () =>
  options().map((o) => [
    o.querySelector(".settings-find__title")?.textContent,
    o.querySelector(".settings-find__path")?.textContent,
  ]);
const marked = () => options().find((o) => o.getAttribute("aria-selected") === "true");
const go = async (state: State = team(), path = "settings") => {
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(6);
  return r;
};
const list = () => document.querySelector<HTMLElement>(".settings-find__rest");

describe("the field", () => {
  test("typing swaps the list for the results, and clearing or Escape brings it back", async () => {
    await go();
    expect(list()?.hidden).toBe(false);
    await type("fuso");
    expect(list()?.hidden).toBe(true);
    expect(found()).toEqual([
      ["Fuso horário", "Geral › Empresa"],
      ["Fuso horário", "Sua conta › Perfil"],
    ]);
    expect(screen().getByText("2 configurações encontradas")).toBeTruthy();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Limpar busca" })));
    expect(list()?.hidden).toBe(false);
    expect(options()).toEqual([]);
    await type("fuso");
    await key("Escape");
    expect(field().value).toBe("");
    expect(list()?.hidden).toBe(false);
  });

  test("accents and case don't matter, and nothing found says so", async () => {
    await go();
    await type("NOTIFICACOES");
    expect(found()[0]).toEqual(["Notificações", "Sua conta"]);
    await type("xyzzy");
    expect(options()).toEqual([]);
    expect(screen().getByText("Nenhuma configuração para “xyzzy”")).toBeTruthy();
  });

  test("people's own words find it: senha, gasto", async () => {
    await go();
    await type("senha");
    expect(found()).toContainEqual(["Criar uma senha nova", "Sua conta › Perfil"]);
    expect(found()).toContainEqual(["Senhas e acessos", "Apps conectados"]);
    await type("gasto");
    expect(found()).toContainEqual(["IA e plano", "Ajustes"]);
    expect(found()).toContainEqual(["Tetos de uso", "IA e plano › IA e uso"]);
  });

  test("the switch that turns Gestão off is found by what it takes away", async () => {
    await go();
    await type("agência");
    expect(found()).toContainEqual(["Gestão de projetos", "Geral › Empresa"]);
  });

  test("the technical sections are found without Modo técnico, and open under Geral", async () => {
    const { router } = await go();
    await type("auditoria");
    const history = options().find((o) => o.textContent?.startsWith("Histórico"));
    expect(history?.textContent).toBe("HistóricoGeral");
    await act(async () => fireEvent.click(history as HTMLElement));
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/audit`);
    const body = document.querySelector<HTMLElement>(".settings__body") as HTMLElement;
    expect(within(body).getByRole("heading", { level: 2, name: "Histórico" })).toBeTruthy();
    expect(within(body).getByRole("link", { name: "Geral" })).toBeTruthy();
  });

  test("the arrows walk the results round, and Enter opens the marked one", async () => {
    const { router } = await go();
    await type("fuso");
    expect(marked()).toBe(options()[0]);
    expect(field().getAttribute("aria-activedescendant")).toBe(options()[0]?.id ?? "");
    await key("ArrowUp");
    expect(marked()).toBe(options()[1]);
    await key("ArrowDown");
    expect(marked()).toBe(options()[0]);
    await key("ArrowDown");
    await key("Enter");
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/account`);
    expect(field().value).toBe("");
    expect(document.querySelector("[data-found]")).toBe(document.querySelector('[data-setting="account-zone"]'));
  });

  test("the Enter that chose a setting of the open section doesn't count as the person moving on", async () => {
    const { router } = await go(team(), "settings/general");
    await type("excluir workspace");
    await key("Enter");
    expect(document.querySelector("[data-found]")?.contains(document.getElementById("sec-delete"))).toBe(true);
    expect(router.state.location.search).toHaveProperty("setting", "deleteOrg");
  });
});

describe("landing", () => {
  const lit = () => document.querySelector<HTMLElement>("[data-found]");

  test("a setting lights up, takes the focus and leaves the address", async () => {
    const { router } = await go(team(), "settings/general?setting=orgTimezone");
    expect(lit()?.dataset.setting).toBe("org-timezone");
    expect(document.activeElement).toBe(lit());
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("setting"), { timeout: 3_000 });
    await waitFor(() => expect(lit()).toBeNull(), { timeout: 4_000 });
  });

  test("one in Governança opens its tab, from another tab too", async () => {
    await go(team(), "settings/governance");
    await type("lgpd");
    const dlp = options().find((o) => o.getAttribute("href")?.includes("setting=dlp"));
    expect(dlp?.querySelector(".settings-find__path")?.textContent).toStartWith("Governança › ");
    await act(async () => fireEvent.click(dlp as HTMLElement));
    await settle(8);
    expect(lit()?.contains(document.getElementById("gov-dlp"))).toBe(true);
  });

  test("Modo técnico opens its fold", async () => {
    await go(team(), "settings/start?setting=devMode");
    expect(lit()?.dataset.setting).toBe("start-dev");
  });

  test("an address that names no setting opens the section as ever", async () => {
    const { router } = await go(team(), "settings/general?setting=nope");
    expect(lit()).toBeNull();
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("setting"));
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/general`);
  });
});

test("⌘K finds the settings by the same index", async () => {
  const { router } = await go(team(), "home");
  await act(async () => fireEvent.keyDown(window, { key: "k", metaKey: true, ctrlKey: true }));
  await settle(4);
  const dialog = screen().getByRole("dialog");
  const box = within(dialog).getByRole("combobox");
  await act(async () => fireEvent.change(box, { target: { value: "tamanho do texto" } }));
  await settle(4);
  const option = within(dialog).getByRole("option", { name: /Tamanho do texto/ });
  expect(option.textContent).toContain("Sua conta › Perfil");
  await act(async () => fireEvent.click(option));
  await settle(8);
  expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/account`);
  expect(document.querySelector<HTMLElement>("[data-found]")?.dataset.setting).toBe("chat-text-size");
});
