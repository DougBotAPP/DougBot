import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, type FakeState, ORG_ID, seedDm, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

/** A new agent's setup checklist (ADR 0155 §2): the top of its DM, in its voice, for whoever sets it up. */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const withSetup = (state: FakeState, done: ("ai" | "apps" | "where" | "how")[] = []) => {
  const ada = state.agents.find((a) => a.id === ADA_ID);
  if (ada) ada.setup = { role: "dev", done };
  return state;
};
const openDm = async (state: FakeState) => {
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api: createFakeApi(state) });
  await settle(8);
};
const card = () => document.body.querySelector<HTMLElement>(".setup-cl");
const click = async (el: Element, rounds = 6) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};

describe("the setup checklist in a new agent's DM", () => {
  test("its greeting and its steps; a step its data already says is done shows done", async () => {
    const state = withSetup(seedState());
    await openDm(state);
    const c = card();
    expect(c).toBeTruthy();
    expect(document.body.textContent).toContain("Pra eu começar, me ajuda com estas coisas rápidas:");
    // In its chat (ADR 0164): its AI, apps and channels; how it works stays on its page. Who it talks to is no step:
    // the whole team (docs/adr/doug-0201).
    expect(c?.querySelectorAll(".setup-row")).toHaveLength(3);
    expect(c?.querySelectorAll(".setup-cl__meter i")).toHaveLength(3);
    // It thinks already (the AI status says ready) and it is in #eng: two of the three counted done.
    expect(c?.textContent).toContain("Já tenho uma IA para pensar");
    expect(c?.textContent).toContain("2 de 3");
    // On top, its sky, awake (it can think).
    expect(c?.querySelector(".nac-band[data-lit]")).toBeTruthy();
  });

  test("a long conversation brings the setup card back with its first rows, only once", async () => {
    const state = withSetup(seedState());
    const channelId = seedDm(state, { type: "agent", id: ADA_ID });
    const first = state.messages.find((m) => m.channelId === channelId);
    if (!first) throw new Error("Missing DM");
    for (let i = 1; i < 30; i++) {
      state.messages.push({
        ...first,
        id: `msg-${i}`,
        createdAt: new Date(Date.parse(first.createdAt) + i * 1000).toISOString(),
      });
    }
    const original = globalThis.IntersectionObserver;
    let reveal: (() => void) | undefined;
    globalThis.IntersectionObserver = class extends original {
      constructor(
        private readonly callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        super(callback, options);
      }
      override observe(target: Element) {
        if (target.classList.contains("channel__window-sentinel")) {
          reveal = () => this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
        }
      }
    };
    try {
      await openDm(state);
      const box = document.querySelector<HTMLElement>(".channel__messages");
      if (!box) throw new Error("Missing timeline");
      expect(box.querySelector('[data-message-id="msg-29"]')).toBeTruthy();
      expect(card()).toBeNull();
      expect(reveal).toBeDefined();
      Object.defineProperty(box, "clientHeight", { configurable: true, value: 500 });
      Object.defineProperty(box, "scrollHeight", { configurable: true, value: 2400 });
      await act(async () => {
        reveal?.();
        await new Promise<void>((done) => requestAnimationFrame(() => done()));
      });
      await settle(5);
      expect(box.querySelector(`[data-message-id="${first.id}"]`)).toBeTruthy();
      expect(box.querySelectorAll(".setup-cl")).toHaveLength(1);
      expect(box.querySelector('[data-message-id="msg-29"]')).toBeTruthy();
    } finally {
      globalThis.IntersectionObserver = original;
    }
  });

  test("made from its card it says what it said there, in its own voice (ADR 0164)", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) ada.setup = { role: "dev", done: ["how"], hello: "Programo, reviso PRs e investigo bugs." };
    await openDm(state);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Programo, reviso PRs e investigo bugs.");
    expect(text).not.toContain("Você me pediu");
    expect(text).not.toContain("bugs..");
  });

  test("closing it drops the card and the ask for good, with the steps left as they were (ADR 0155 §2)", async () => {
    const state = withSetup(seedState());
    await openDm(state);
    await click(within(card() as HTMLElement).getByRole("button", { name: "Fechar" }));
    expect(state.calls).toContainEqual({ method: "agents.closeSetup", args: [ORG_ID, ADA_ID] });
    expect(card()).toBeNull();
    expect(document.body.textContent).not.toContain("me ajuda com estas coisas");
    expect(state.agents.find((a) => a.id === ADA_ID)?.setup).toEqual({ role: "dev", done: [], closed: true });
    // Its page doesn't ask either, opened again.
    cleanup();
    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(8);
    expect(card()).toBeNull();
  });

  test("with nothing left, its greeting asks for no help over a card that is all done", async () => {
    const state = withSetup(seedState(), ["apps", "how"]);
    await openDm(state);
    expect(card()?.textContent).toContain("3 de 3");
    expect(document.body.textContent).not.toContain("Pra eu começar");
  });

  test("an agent made before the checklist shows none: its empty conversation as before", async () => {
    const state = seedState();
    await openDm(state);
    expect(card()).toBeNull();
  });

  test("alone in a personal workspace there is no channel to join: no such step, back once someone joins (ADR 0159)", async () => {
    const personal = (alone: boolean) => {
      const state = withSetup(seedState());
      const org = state.me?.organizations[0];
      if (org) org.mode = "personal";
      if (alone) state.members = state.members.filter((m) => m.userId === state.me?.user.id);
      return state;
    };
    await openDm(personal(true));
    expect(card()?.querySelectorAll(".setup-row")).toHaveLength(2);
    cleanup();
    await openDm(personal(false));
    expect(card()?.querySelectorAll(".setup-row")).toHaveLength(3);
  });
});

describe("a template agent's greeting", () => {
  test("in its own role, never 'Você me pediu', and never a doubled period", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) {
      ada.setup = { role: null, done: [] };
      ada.role = "Atendimento";
      ada.instructions = "Responde os clientes no WhatsApp.";
    }
    await openDm(state);
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Você me pediu");
    expect(text).toContain("Eu sou a Ada. Minha função aqui: atendimento.");
  });

  test('a role that is a job reads as well as one that is an area, never "o novo de editor"', async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) {
      ada.setup = { role: null, done: [] };
      ada.role = "Editor de vídeo";
    }
    await openDm(state);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Minha função aqui: editor de vídeo.");
    expect(text).not.toMatch(/nov[oa] de editor/);
  });

  test("an agent with no role says back what it was asked, closing its sentence once", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) {
      ada.setup = { role: null, done: [] };
      ada.role = "";
      ada.instructions = "Responde os clientes no WhatsApp.";
    }
    await openDm(state);
    expect(document.body.textContent).toContain("Você me pediu: “Responde os clientes no WhatsApp”.");
    expect(document.body.textContent).not.toContain(".”.");
  });

  test("apps skipped on the right hand's card stay skipped for the team's agents", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) ada.setup = { role: "dev", done: [] };
    if (ada)
      state.agents.push({
        ...ada,
        id: "doug-x",
        name: "Doug",
        handle: "doug",
        builtin: "right_hand",
        setup: { role: null, done: ["apps"] },
      });
    await openDm(state);
    expect(card()?.textContent).toContain("Sem apps por enquanto");
  });
});
