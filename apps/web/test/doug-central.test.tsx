import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { keys } from "@dougbot/client";
import { Menu } from "@dougbot/ui";
import { DEFAULT_PROACTIVITY } from "@dougbot/ui/proactivity";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { DougCentralMenuItem, DougCentralSwitchRow } from "@/components/doug-central/SwitchEntry";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { BETA_ID, dougDecision, dougWorkspace, GAMA_ID, threeWorkspaces, withDougCentral } from "./fake-doug-central";
import { pick } from "./new-agent-flow";
import { renderApp, renderPage, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const click = (el: Element) => act(async () => fireEvent.click(el));
const type = (el: Element, value: string) => act(async () => fireEvent.change(el, { target: { value } }));
const HOUR = 3_600_000;
const inHours = (h: number) => new Date(Date.now() + h * HOUR).toISOString();

/** A Radix menu opened from the keyboard, as the other screen tests open them. */
async function openMenu(trigger: HTMLElement) {
  trigger.focus();
  await act(async () => {
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter" });
  });
  await settle(2);
  return screen().getByRole("menu");
}

/** Doug Central at `/central`, with Acme, Beta and Gama and the decisions given. */
async function openCentral(options: Parameters<typeof withDougCentral>[2] = {}) {
  const state = seedState();
  const api = createFakeApi(state);
  const fake = withDougCentral(api, state, options);
  const app = await renderApp("/central", { api });
  await waitFor(() => expect(document.querySelector(".dgc-roster")).not.toBeNull());
  return { ...app, api, state, fake };
}

const tiles = () => [...document.querySelectorAll<HTMLElement>(".dgc-roster .dgc-tile")];
const hero = () => document.querySelector<HTMLElement>(".dgc-hero") as HTMLElement;
const heroTitle = () => hero().querySelector(".dgc-hero__title")?.textContent;

/** Three decisions in three urgencies: Acme's due in an hour, Beta's sensitive one tomorrow, Acme's with no date. */
function threeDecisions() {
  return [
    dougDecision({ targetId: "a1", orgId: ORG_ID, title: "Publicar o post de lançamento", dueAt: inHours(1) }),
    dougDecision({
      targetId: "b1",
      orgId: BETA_ID,
      title: "Enviar a proposta ao cliente",
      dueAt: inHours(30),
      risk: "high",
    }),
    dougDecision({ targetId: "a2", orgId: ORG_ID, title: "Responder o comentário no anúncio" }),
  ];
}

describe("Doug Central: the Dougs", () => {
  test("one card per workspace's Doug, each in its own color, the workspace's name small under it", async () => {
    await openCentral();
    expect(screen().getByRole("heading", { level: 1, name: "Doug Central" })).toBeTruthy();
    const cards = tiles();
    expect(cards).toHaveLength(3);
    const colors = cards.map((c) => c.querySelector(".db-doug-tile")?.getAttribute("data-color"));
    expect(colors).toEqual(["green", "pink", "orange"]);
    expect(new Set(colors).size).toBe(3);
    for (const [i, name] of ["Acme", "Beta Comunicação e Marketing Digital", "Gama"].entries()) {
      const card = cards[i] as HTMLElement;
      expect(card.querySelector(".dgc-id__text b")?.textContent).toBe("Doug");
      expect(card.querySelector(".dgc-id__text .dgc-ws")?.textContent).toBe(name);
    }
    // What each one does now, in words.
    expect(within(cards[0] as HTMLElement).getByText("2 decisões para você")).toBeTruthy();
    expect(within(cards[2] as HTMLElement).getByText("Tudo tranquilo")).toBeTruthy();
    // The Doug at work shows it's live, past its face.
    expect(cards[0]?.querySelector(".dgc-id__dot")).not.toBeNull();
    expect(cards[2]?.querySelector(".dgc-id__dot")).toBeNull();
  });

  test("a workspace that didn't answer or is suspended reads so, and the others keep working", async () => {
    const workspaces = threeWorkspaces();
    workspaces[1] = { ...(workspaces[1] as (typeof workspaces)[number]), state: "unavailable", decisions: 0 };
    workspaces[2] = { ...(workspaces[2] as (typeof workspaces)[number]), standing: "suspended" };
    await openCentral({ workspaces, decisions: [threeDecisions()[0] as ReturnType<typeof dougDecision>] });
    const [acme, beta, gama] = tiles() as [HTMLElement, HTMLElement, HTMLElement];
    expect(within(beta).getByText("Não deu para ler agora")).toBeTruthy();
    expect(beta.hasAttribute("data-dim")).toBe(true);
    expect(within(gama).getByText("Suspenso")).toBeTruthy();
    expect(within(gama).getByRole("button", { name: "Abrir o workspace Gama" }).hasAttribute("disabled")).toBe(true);
    expect(acme.hasAttribute("data-dim")).toBe(false);
    expect(screen().getByText(/1 workspace não respondeu agora/)).toBeTruthy();
    // Acme's decision is still there to decide.
    expect(heroTitle()).toBe("Publicar o post de lançamento");
  });

  test("a Doug's color changes at once from its menu, and the server is told", async () => {
    const { fake } = await openCentral();
    const beta = tiles()[1] as HTMLElement;
    const menu = await openMenu(within(beta).getByRole("button", { name: "Mudar a cor" }));
    await click(within(menu).getByRole("menuitem", { name: /Azul/ }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "setColor")).toEqual([
      { method: "setColor", args: [BETA_ID, "blue"] },
    ]);
    expect((tiles()[1] as HTMLElement).querySelector(".db-doug-tile")?.getAttribute("data-color")).toBe("blue");
  });

  test("with no Doug Central on the server, the page says so instead of failing", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    await renderApp("/central", { api });
    await waitFor(() => expect(screen().getByText(/A Doug Central ainda não está disponível aqui/)).toBeTruthy());
    expect(document.querySelector(".dgc-roster")).toBeNull();
  });
});

const openFollowUp = {
  id: "entry",
  agentName: "ROSA",
  agentId: "rosa",
  text: "O contrato vence hoje.",
  topic: "deadlines",
  channelId: "dm",
  messageId: "message",
  status: "open",
  createdAt: inHours(-2),
  until: null,
} as const;

describe("Doug Central: the triage", () => {
  test("personal follow-ups use the overview, and open and act only in their original workspace", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const workspaces = threeWorkspaces();
    const open = openFollowUp;
    const digest = {
      ...open,
      status: "digest",
      text: `Acompanhe a proposta ${"x".repeat(150)}`,
      channelId: null,
      messageId: null,
    } as const;
    const fake = withDougCentral(api, state, {
      workspaces: workspaces.map((w) => ({
        ...w,
        initiatives: w.orgId === ORG_ID ? [digest] : w.orgId === BETA_ID ? [open] : [],
      })),
    });
    const calls: unknown[] = [];
    api.proactivity = {
      get: async (orgId) => {
        calls.push(["get", orgId]);
        throw new Error("Unneeded read");
      },
      update: async () => {
        throw new Error("Unneeded update");
      },
      act: async (orgId, input) => {
        calls.push([orgId, input]);
        const workspace = fake.overview.workspaces.find((w) => w.orgId === orgId);
        if (!workspace) throw new Error("Missing workspace");
        workspace.initiatives = workspace.initiatives?.filter((item) => item.id !== input.id);
        return {
          items: [],
          prefs: DEFAULT_PROACTIVITY,
          stats: { sent: 0, accepted: 0, dismissed: 0, ignored: 0, snoozed: 0, costUsd: 0 },
        };
      },
    };
    await renderApp("/central", { api });
    const section = await waitFor(() => screen().getByRole("region", { name: "Acompanhamentos" }));
    const beta = within(within(section).getByRole("region", { name: "Beta Comunicação e Marketing Digital" }));
    const acme = within(within(section).getByRole("region", { name: "Acme" }));
    expect(beta.getByText("Rosa")).toBeTruthy();
    expect(beta.getByText("Em aberto")).toBeTruthy();
    expect(acme.getByText("No resumo")).toBeTruthy();
    expect(screen().queryByText("Você está em dia.")).toBeNull();
    await click(beta.getByText(open.text));
    expect(beta.getByRole("link", { name: "Abrir a conversa" }).getAttribute("href")).toBe(
      `/org/${BETA_ID}/dm/agent/rosa?m=message`,
    );
    expect(calls).toEqual([]);
    await click(beta.getByRole("button", { name: "Resolvido" }));
    await waitFor(() => expect(screen().queryByText(open.text)).toBeNull());
    expect(calls).toEqual([[BETA_ID, { id: open.id, action: "resolve" }]]);
    await click(acme.getByText(digest.text));
    expect(acme.queryByRole("link")).toBeNull();
    await click(acme.getByRole("button", { name: "Dispensar" }));
    await waitFor(() => expect(screen().queryByText(digest.text)).toBeNull());
    expect(calls).toEqual([
      [BETA_ID, { id: open.id, action: "resolve" }],
      [ORG_ID, { id: digest.id, action: "dismiss" }],
    ]);
    expect(screen().getByText("Você está em dia.")).toBeTruthy();
  });

  test("another person in the same workspace starts with their own overview, even while the old one is fresh", async () => {
    const { state, fake, services } = await openCentral({
      workspaces: [dougWorkspace({ orgId: ORG_ID, name: "Acme", initiatives: [openFollowUp] })],
    });
    expect(screen().getByText(openFollowUp.text)).toBeTruthy();
    if (!state.me) throw new Error("Missing session");
    fake.overview = { ...fake.overview, workspaces: [dougWorkspace({ orgId: ORG_ID, name: "Acme", initiatives: [] })] };
    state.me = { ...state.me, user: { ...state.me.user, id: "another-user" } };
    await act(async () => {
      services.queryClient.setQueryData(keys.me, state.me);
    });
    await waitFor(() => expect(screen().getByText("Você está em dia.")).toBeTruthy());
    expect(screen().queryByText(openFollowUp.text)).toBeNull();
    expect(fake.calls.filter((c) => c.method === "overview")).toHaveLength(2);
  });

  test("the most urgent decision leads; a row in the queue or the arrows bring another to the front", async () => {
    await openCentral({ decisions: threeDecisions() });
    expect(heroTitle()).toBe("Publicar o post de lançamento");
    expect(hero().querySelector(".dgc-hero__by .dgc-ws")?.textContent).toBe("Acme");
    const queue = document.querySelector(".dgc-queue") as HTMLElement;
    const rows = within(queue).getAllByRole("button");
    expect(rows.map((r) => r.querySelector("b")?.textContent)).toEqual([
      "Enviar a proposta ao cliente",
      "Responder o comentário no anúncio",
    ]);
    // Each row names its workspace, small.
    expect(rows[0]?.querySelector(".dgc-ws")?.textContent).toBe("Beta Comunicação e Marketing Digital");
    await click(rows[1] as HTMLElement);
    expect(heroTitle()).toBe("Responder o comentário no anúncio");
    await act(async () => fireEvent.keyDown(document.body, { key: "ArrowRight" }));
    expect(heroTitle()).toBe("Publicar o post de lançamento");
    await act(async () => fireEvent.keyDown(document.body, { key: "ArrowLeft" }));
    expect(heroTitle()).toBe("Responder o comentário no anúncio");
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    expect(heroTitle()).toBe("Publicar o post de lançamento");
  });

  test("Aprovar on a plain decision is the yes itself", async () => {
    const { fake } = await openCentral({ decisions: threeDecisions() });
    await click(within(hero()).getByRole("button", { name: "Aprovar" }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "decide")).toEqual([
      {
        method: "decide",
        args: [{ orgId: ORG_ID, kind: "approval", targetId: "a1", decision: "approve" }],
      },
    ]);
    expect(screen().getByText("Aprovada")).toBeTruthy();
    expect(heroTitle()).toBe("Enviar a proposta ao cliente");
  });

  test("a sensitive decision asks once more: nothing is approved until the person confirms", async () => {
    const { fake } = await openCentral({ decisions: [threeDecisions()[1] as ReturnType<typeof dougDecision>] });
    expect(within(hero()).getByText("Ação sensível")).toBeTruthy();
    await click(within(hero()).getByRole("button", { name: "Aprovar" }));
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "Aprovar esta ação?" }));
    expect(within(dialog).getByText(/o agente a executa em Beta Comunicação e Marketing Digital/)).toBeTruthy();
    expect(fake.calls.some((c) => c.method === "decide")).toBe(false);
    // Cancel: still nothing.
    await click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await settle();
    expect(fake.calls.some((c) => c.method === "decide")).toBe(false);
    await click(within(hero()).getByRole("button", { name: "Aprovar" }));
    const again = await waitFor(() => screen().getByRole("dialog", { name: "Aprovar esta ação?" }));
    await click(within(again).getByRole("button", { name: "Aprovar" }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "decide").map((c) => c.args[0])).toEqual([
      { orgId: BETA_ID, kind: "approval", targetId: "b1", decision: "approve" },
    ]);
  });

  test("Pedir ajuste sends the person's words to the agent, and asks for them first", async () => {
    const { fake } = await openCentral({ decisions: threeDecisions() });
    await click(within(hero()).getByRole("button", { name: "Pedir ajuste" }));
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "Pedir ajuste" }));
    const send = within(dialog).getByRole("button", { name: "Enviar ao agente" });
    expect(send.hasAttribute("disabled")).toBe(true);
    await type(within(dialog).getByRole("textbox", { name: "O que deve mudar?" }), "Troque a foto da capa");
    await click(within(dialog).getByRole("button", { name: "Enviar ao agente" }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "decide").map((c) => c.args[0])).toEqual([
      { orgId: ORG_ID, kind: "approval", targetId: "a1", decision: "adjust", reason: "Troque a foto da capa" },
    ]);
  });

  test("a batch goes to each workspace's own Doug, and delegating approves nothing", async () => {
    const { fake } = await openCentral({ decisions: threeDecisions() });
    await click(screen().getByRole("button", { name: "Selecionar" }));
    const queue = document.querySelector(".dgc-queue") as HTMLElement;
    const rows = within(queue).getAllByRole("button");
    expect(rows).toHaveLength(3);
    await click(rows[0] as HTMLElement);
    await click(rows[1] as HTMLElement);
    expect(rows[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(screen().getByText("2 selecionadas")).toBeTruthy();
    await click(screen().getByRole("button", { name: "Delegar aos Dougs" }));
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "Delegar ao Doug" }));
    const groups = [...dialog.querySelectorAll(".dgc-sheet__groups li")].map((li) => li.textContent);
    expect(groups).toEqual(["Acme1 decisão", "Beta Comunicação e Marketing Digital1 decisão"]);
    expect(within(dialog).getByText(/Delegar não aprova nada sensível/)).toBeTruthy();
    await click(within(dialog).getByRole("button", { name: "Delegar" }));
    await settle();
    const delegated = fake.calls.filter((c) => c.method === "delegate");
    expect(delegated).toHaveLength(1);
    const input = delegated[0]?.args[0] as { items: unknown[]; clientId?: string };
    expect(input.items).toEqual([
      { orgId: ORG_ID, kind: "approval", targetId: "a1" },
      { orgId: BETA_ID, kind: "approval", targetId: "b1" },
    ]);
    expect(typeof input.clientId).toBe("string");
    // Delegating is never a yes.
    expect(fake.calls.some((c) => c.method === "decide")).toBe(false);
  });

  test("with nothing waiting: Você está em dia.", async () => {
    await openCentral({ decisions: [] });
    expect(screen().getByRole("heading", { name: "Você está em dia." })).toBeTruthy();
    expect(document.querySelector(".dgc-hero")).toBeNull();
  });
});

describe("Doug Central: the global command", () => {
  test("Automático suggests, the person confirms, each Doug gets its own message, and a partial failure says where", async () => {
    const { fake } = await openCentral();
    fake.route = {
      mode: "several",
      orgIds: [ORG_ID, BETA_ID],
      candidates: [
        { orgId: ORG_ID, score: 2, reasons: ["name"] },
        { orgId: BETA_ID, score: 1, reasons: ["decision"] },
      ],
    };
    fake.sendResult = (orgId) =>
      orgId === BETA_ID
        ? { orgId, ok: false, code: "doug_central.not_member", message: "not a member" }
        : { orgId, ok: true, channelId: "dm-01", messageId: "m-01" };
    const box = screen().getByRole("textbox", { name: "Mensagem para os Dougs" });
    await type(box, "Como estão as campanhas de dezembro?");
    await click(screen().getByRole("button", { name: "Enviar" }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "route").map((c) => c.args[0])).toEqual([
      "Como estão as campanhas de dezembro?",
    ]);
    // Nothing goes before the person confirms.
    expect(fake.calls.some((c) => c.method === "dispatch")).toBe(false);
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "A Doug Central sugere" }));
    expect(within(dialog).getByText("Cada Doug recebe apenas a mensagem enviada a ele.")).toBeTruthy();
    const checks = within(dialog).getAllByRole("checkbox");
    expect(checks.map((c) => c.getAttribute("aria-checked"))).toEqual(["true", "true", "false"]);
    await click(within(dialog).getByRole("button", { name: "Enviar para 2 Dougs" }));
    await settle();
    const sent = fake.calls.filter((c) => c.method === "dispatch").map((c) => c.args[0]) as {
      orgIds: string[];
      body: string;
      clientId: string;
    }[];
    expect(sent).toHaveLength(1);
    expect(sent[0]?.orgIds).toEqual([ORG_ID, BETA_ID]);
    expect(sent[0]?.body).toBe("Como estão as campanhas de dezembro?");
    expect(sent[0]?.clientId).toMatch(/.+/);
    const results = screen().getByRole("region", { name: "Respostas dos Dougs" });
    const lines = [...results.querySelectorAll(".dgc-result")];
    expect(lines).toHaveLength(2);
    expect(lines[0]?.hasAttribute("data-ok")).toBe(true);
    expect(lines[0]?.textContent).toContain("Entregue");
    expect(lines[1]?.hasAttribute("data-ok")).toBe(false);
    expect(lines[1]?.textContent).toContain("Não foi");
    expect(within(results).getAllByRole("button", { name: "Abrir a conversa" })).toHaveLength(1);
  });

  test("one Doug picked gets the message at once; Todos os Dougs is confirmed first", async () => {
    const { fake } = await openCentral();
    const chip = () => screen().getByRole("button", { name: /^Quem recebe:/ });
    let menu = await openMenu(chip());
    await click(within(menu).getByRole("menuitem", { name: /Gama/ }));
    await settle();
    expect(screen().getByRole("textbox", { name: "Mensagem para os Dougs" }).getAttribute("placeholder")).toBe(
      "Escreva para o Doug de Gama",
    );
    await type(screen().getByRole("textbox", { name: "Mensagem para os Dougs" }), "Bom dia");
    await click(screen().getByRole("button", { name: "Enviar" }));
    await settle();
    expect(
      fake.calls.filter((c) => c.method === "dispatch").map((c) => (c.args[0] as { orgIds: string[] }).orgIds),
    ).toEqual([[GAMA_ID]]);
    menu = await openMenu(chip());
    await click(within(menu).getByRole("menuitem", { name: /Todos os Dougs/ }));
    await type(screen().getByRole("textbox", { name: "Mensagem para os Dougs" }), "Reunião às 15h");
    await click(screen().getByRole("button", { name: "Enviar" }));
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "Enviar para estes Dougs?" }));
    expect(fake.calls.filter((c) => c.method === "dispatch")).toHaveLength(1);
    expect(within(dialog).getByText("Cada Doug recebe apenas a mensagem enviada a ele.")).toBeTruthy();
    await click(within(dialog).getByRole("button", { name: "Enviar para 3 Dougs" }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "dispatch")).toHaveLength(2);
  });

  test("Voz ao vivo sits in the empty box and says when no Doug is picked", async () => {
    await openCentral();
    const voice = screen().getByRole("button", { name: "Voz ao vivo" });
    expect(voice.classList.contains("vd-voice")).toBe(true);
    await click(voice);
    expect(screen().getByText("Escolha um Doug para falar ao vivo.")).toBeTruthy();
  });
});

describe("Doug Central: the offer and the way in", () => {
  test("offered over the workspace at two or more; Agora não is a no the server keeps", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const fake = withDougCentral(api, state, { prefs: { enabled: false, shouldOffer: true } });
    await renderApp(`/org/${ORG_ID}`, { api });
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "Todos os seus Dougs em um lugar só" }), {
      timeout: 5000,
    });
    expect(within(dialog).getByText(/Você está em 3 workspaces/)).toBeTruthy();
    await click(within(dialog).getByRole("button", { name: "Agora não" }));
    await settle();
    expect(fake.calls.filter((c) => c.method === "setPrefs").map((c) => c.args[0])).toEqual([{ offerDismissed: true }]);
    expect(screen().queryByRole("dialog", { name: "Todos os seus Dougs em um lugar só" })).toBeNull();
    expect(state.me?.dougCentral?.shouldOffer).toBe(false);
  });

  test("Ativar Doug Central turns it on and opens it", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const fake = withDougCentral(api, state, { prefs: { enabled: false, shouldOffer: true } });
    const { router } = await renderApp(`/org/${ORG_ID}`, { api });
    const dialog = await waitFor(() => screen().getByRole("dialog", { name: "Todos os seus Dougs em um lugar só" }), {
      timeout: 5000,
    });
    await click(within(dialog).getByRole("button", { name: "Ativar Doug Central" }));
    await settle(4);
    expect(fake.calls.filter((c) => c.method === "setPrefs").map((c) => c.args[0])).toEqual([{ enabled: true }]);
    await waitFor(() => expect(router.state.location.pathname).toBe("/central"));
  });

  test("not offered to someone in one workspace", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    withDougCentral(api, state, {
      prefs: { enabled: false, shouldOffer: false },
      workspaces: [dougWorkspace({ orgId: ORG_ID, name: "Acme" })],
    });
    await renderApp(`/org/${ORG_ID}`, { api });
    await settle(6);
    expect(screen().queryByRole("dialog", { name: "Todos os seus Dougs em um lugar só" })).toBeNull();
  });

  test("the app opens in Doug Central for someone who chose to start there", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    withDougCentral(api, state, { prefs: { enabled: true, startHere: true } });
    const { router } = await renderApp("/", { api });
    await waitFor(() => expect(router.state.location.pathname).toBe("/central"));
  });

  test("Ao abrir o app offers Doug Central with two workspaces; choosing it turns it on, another choice leaves it", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const fake = withDougCentral(api, state, { prefs: { enabled: false, shouldOffer: true } });
    sessionStorage.setItem("dougbot:doug-central-offer-skipped", "1");
    await renderApp(`/org/${ORG_ID}/settings/account`, { api });
    await settle(6);
    const choice = () => screen().getByRole("combobox", { name: "Ao abrir o app" });
    await pick(choice(), /Doug Central/);
    expect(fake.calls.filter((c) => c.method === "setPrefs").map((c) => c.args[0])).toEqual([
      { startHere: true, enabled: true },
    ]);
    await settle();
    expect(choice().textContent).toContain("Doug Central");
    await pick(choice(), "Onde você parou");
    expect(fake.calls.filter((c) => c.method === "setPrefs").map((c) => c.args[0])).toEqual([
      { startHere: true, enabled: true },
      { startHere: false },
    ]);
    expect(state.me?.organizations[0]?.start).toEqual({ page: "last", channelId: null });
  });

  test("the switcher's first row is Doug Central: its mark, what waits and how many workspaces", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    withDougCentral(api, state, { decisions: threeDecisions() });
    const me = await api.account.me();
    if (!me) throw new Error("signed in");
    await renderPage(<DougCentralSwitchRow me={me} onDone={() => {}} />, { api });
    const row = await waitFor(() => screen().getByRole("button", { name: /Doug Central/ }));
    expect(row.textContent).toContain("Seus Dougs · 3 workspaces");
    await waitFor(() => expect(row.querySelector(".vd-wsmenu__count")?.textContent).toBe("3"));
    expect(row.querySelector(".db-doug-tile")).not.toBeNull();
  });

  test("the account menu lists Doug Central too, and nothing for a server without it", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    withDougCentral(api, state);
    const me = await api.account.me();
    if (!me) throw new Error("signed in");
    await renderPage(
      <Menu label="Workspaces" trigger={<button type="button">Abrir</button>}>
        <DougCentralMenuItem me={me} />
      </Menu>,
      { api },
    );
    const menu = await openMenu(screen().getByRole("button", { name: "Abrir" }));
    expect(within(menu).getByRole("menuitem", { name: /Doug Central/ })).toBeTruthy();
    cleanup();
    const bare = seedState();
    const plain = createFakeApi(bare);
    const meBare = await plain.account.me();
    if (!meBare) throw new Error("signed in");
    await renderPage(
      <Menu label="Workspaces" trigger={<button type="button">Abrir</button>}>
        <DougCentralMenuItem me={meBare} />
      </Menu>,
      { api: plain },
    );
    const empty = await openMenu(screen().getByRole("button", { name: "Abrir" }));
    expect(within(empty).queryByRole("menuitem", { name: /Doug Central/ })).toBeNull();
  });
});

describe("Doug Central: layout on every screen", () => {
  const css = () => Bun.file(new URL("../src/pages/doug-central.css", import.meta.url).pathname).text();
  const block = (sheet: string, at: string) => {
    const start = sheet.indexOf(at);
    if (start < 0) return "";
    let depth = 0;
    for (let i = sheet.indexOf("{", start); i < sheet.length; i++) {
      if (sheet[i] === "{") depth++;
      else if (sheet[i] === "}" && --depth === 0) return sheet.slice(start, i + 1);
    }
    return "";
  };

  test("four Dougs a row on a computer, three on a tablet, two on a phone", async () => {
    const sheet = await css();
    expect(block(sheet, ".dgc-roster__list {")).toContain("repeat(4, minmax(0, 1fr))");
    expect(block(sheet, "@media (max-width: 1023px)")).toContain("repeat(3, minmax(0, 1fr))");
    const phone = block(sheet, "@media (max-width: 760px)");
    expect(phone).toContain("repeat(2, minmax(0, 1fr))");
    // The hero stacks on a phone and its first action takes the row.
    expect(phone).toMatch(/\.dgc-hero \{\s*grid-template-columns: 1fr;/);
    expect(phone).toContain(".dgc-hero__actions > .ac-btn--primary");
  });

  test("the page clears the desktop window's buttons and its head drags the window", async () => {
    const sheet = await css();
    expect(block(sheet, ".dgc__page {")).toContain("var(--desktop-strip-h, 0px)");
    await openCentral();
    const head = document.querySelector(".dgc-head") as HTMLElement;
    expect(head.hasAttribute("data-tauri-drag-region")).toBe(true);
    // Its controls stay clickable in a drag region (desktop.css: buttons are no-drag).
    expect(within(head).getByRole("button", { name: /Ouvir ronda/ }).tagName).toBe("BUTTON");
  });

  test("cards and tiles are the kit's fake glass; motion only for those who allow it", async () => {
    const sheet = await css();
    expect(sheet).not.toContain("backdrop-filter");
    expect(sheet).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.dgc-signal i \{\s*animation/);
    await openCentral({ decisions: threeDecisions() });
    for (const card of [...tiles(), hero()]) expect(card.classList.contains("vd-card")).toBe(true);
  });
});
