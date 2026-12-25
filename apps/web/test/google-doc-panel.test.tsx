import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { GoogleDocAction, GoogleDocRequests, GoogleDocView } from "@dougbot/client";
import { ApiError } from "@dougbot/client";
import { environmentManager, focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { SEAL_MS } from "@/components/google-doc/GoogleDocPanel";
import { ASKING_MS } from "@/components/google-doc/GoogleDocPassage";
import { STORAGE_KEYS } from "@/lib/storage";
import { ADA_ID, createFakeApi, ENG_ID, type FakeState, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** Globals a test replaced, put back after it. */
const restores: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const put of restores.splice(0).reverse()) put();
});

/**
 * The page's timers of exactly this length, held until the test runs them: no real waiting, and a timer of another
 * length never stands in. The rest run as they are.
 */
function holdTimers(kind: "Timeout" | "Interval", length: number) {
  const held = new Map<unknown, () => void>();
  const real = { set: globalThis[`set${kind}`], clear: globalThis[`clear${kind}`] };
  const fake = {
    set: (run: () => void, ms?: number) => {
      if (ms !== length) return real.set(run, ms);
      const id = {};
      held.set(id, run);
      return id;
    },
    clear: (id: Parameters<typeof clearTimeout>[0]) => {
      if (!held.delete(id)) real.clear(id);
    },
  };
  Object.assign(globalThis, { [`set${kind}`]: fake.set, [`clear${kind}`]: fake.clear });
  restores.push(() => Object.assign(globalThis, { [`set${kind}`]: real.set, [`clear${kind}`]: real.clear }));
  return () =>
    act(async () => {
      for (const [id, run] of [...held]) {
        // A timeout runs once; an interval stays for its next turn.
        if (kind === "Timeout") held.delete(id);
        run();
      }
    });
}

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};

/** Our reading of the document, for when Google's editor, which a window this wide opens on, doesn't open. */
const TEXT = "Ver só o texto";
const read = async (panel: HTMLElement) => {
  await click(within(panel).getByRole("combobox", { name: "Conta do Google que abre o arquivo" }));
  await click(screen().getByRole("option", { name: new RegExp(TEXT) }));
};

const LINK = "https://docs.google.com/document/d/1DocAbcdefghij/edit?tab=t.0";

function viewOf(state: GoogleDocView["state"], approvalId: string): GoogleDocView {
  const done = state === "applied";
  const mark = done ? "changed" : state === "pending" ? "pending" : null;
  return {
    approvalId,
    documentId: "1DocAbcdefghij",
    tabId: "t.0",
    title: "Proposta Acme",
    url: LINK,
    account: "ana@acme.com",
    revisionId: done ? "rev-2" : "rev-1",
    state,
    editId: done ? "e1" : null,
    canUndo: done,
    paragraphs: [
      { heading: "HEADING_1", bullet: false, segments: [{ text: "Proposta" }] },
      {
        heading: "NORMAL_TEXT",
        bullet: false,
        segments: [
          { text: "Valor: " },
          { text: done ? "R$ 12 mil" : "R$ 10 mil", ...(mark ? { mark } : {}) },
          { text: " por mês." },
        ],
      },
      { heading: "NORMAL_TEXT", bullet: true, segments: [{ text: "Prazo de ", bold: true }, { text: "30 dias" }] },
    ],
    marks: mark ? 1 : 0,
    truncated: false,
    readAt: new Date().toISOString(),
  };
}

/** The seed's first request turned into a Google Doc edit, with the API's document view. */
async function openDocCard(
  status: "pending" | "approved",
  seed?: (state: FakeState, approval: FakeState["approvals"][number]) => void,
) {
  const state: FakeState = seedState();
  const first = state.approvals[0];
  if (!first) throw new Error("no approval");
  first.tool = "google_docs_docs_edit";
  first.status = status;
  first.preview = {
    target: { kind: "google_doc", title: "Proposta Acme", url: LINK, account: "ana@acme.com" },
    changes: [
      {
        kind: "replace",
        before: { lead: "Valor: ", text: "R$ 10 mil", tail: " por mês." },
        after: { lead: "Valor: ", text: "R$ 12 mil", tail: " por mês." },
      },
    ],
  };
  seed?.(state, first);
  const api = createFakeApi(state);
  const calls: string[] = [];
  let current = viewOf(status === "approved" ? "applied" : "pending", first.id);
  api.approvals.googleDoc = async (_org, id) => {
    calls.push(`view ${id}`);
    return current;
  };
  api.approvals.googleDocUndoPreview = async (_org, id) => {
    calls.push(`undo-preview ${id}`);
    return {
      target: { kind: "google_doc", title: "Proposta Acme", url: LINK, account: "ana@acme.com" },
      changes: [
        {
          kind: "replace",
          before: { lead: "Valor: ", text: "R$ 12 mil", tail: " por mês." },
          after: { lead: "Valor: ", text: "R$ 10 mil", tail: " por mês." },
        },
      ],
    };
  };
  api.approvals.undoGoogleDoc = async (_org, id) => {
    calls.push(`undo ${id}`);
    current = { ...viewOf("undone", id), marks: 0, canUndo: false };
    return current;
  };
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(4);
  // Waiting, the request card; decided, the card the conversation keeps of it.
  const card =
    status === "pending"
      ? screen().getByRole("group", { name: "Pedido de autorização" })
      : (screen()
          .getByRole("button", { name: "Ver no documento" })
          .closest("[data-status], li, article") as HTMLElement);
  return { card, calls, id: first.id };
}

describe("a Google Doc edit beside the conversation", () => {
  test("waiting: 'Ver no documento' opens the document with what will change in yellow", async () => {
    const { card, calls, id } = await openDocCard("pending");
    await click(within(card).getByRole("button", { name: "Ver no documento" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    expect(calls).toContain(`view ${id}`);
    await read(panel);
    expect(panel.querySelector("h2.thread-title")?.textContent).toBe("Proposta Acme");
    expect(panel.querySelector(".gdoc-panel__state")?.getAttribute("data-state")).toBe("pending");
    const mark = panel.querySelector(".gdoc-page mark[data-mark='pending']");
    expect(mark?.textContent).toBe("R$ 10 mil");
    expect(panel.querySelector(".gdoc-page h2")?.textContent).toBe("Proposta");
    expect(panel.querySelector(".gdoc-page li strong")?.textContent).toBe("Prazo de ");
    expect(panel.querySelector(".gdoc-panel__google")?.getAttribute("href")).toBe(LINK);
    // Nothing to undo before it went through.
    expect(within(panel).queryByRole("button", { name: "Desfazer" })).toBeNull();
    await click(within(panel).getByRole("button", { name: "Fechar" }));
    expect(screen().queryByRole("complementary", { name: "Documento: Proposta Acme" })).toBeNull();
  });

  test("done: what it wrote in green, and 'Desfazer' shows what goes back before it writes", async () => {
    const { card, calls, id } = await openDocCard("approved");
    await click(within(card).getByRole("button", { name: "Desfazer" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    // Opened on the check: nothing written yet.
    expect(calls).toContain(`undo-preview ${id}`);
    expect(calls).not.toContain(`undo ${id}`);
    expect(panel.querySelector(".gdoc-undo .rq-diff__mark[data-mark='old']")?.textContent).toBe("R$ 12 mil");
    expect(panel.querySelector(".gdoc-undo .rq-diff__mark[data-mark='new']")?.textContent).toBe("R$ 10 mil");
    // Back: the document, its new words in green.
    await click(within(panel).getByRole("button", { name: "Voltar" }));
    await read(panel);
    expect(panel.querySelector(".gdoc-page mark[data-mark='changed']")?.textContent).toBe("R$ 12 mil");
    await click(within(panel).getByRole("button", { name: "Desfazer" }));
    await click(within(panel).getByRole("button", { name: "Desfazer agora" }));
    expect(calls).toContain(`undo ${id}`);
    expect(panel.querySelector(".gdoc-panel__state")?.getAttribute("data-state")).toBe("undone");
    expect(within(panel).queryByRole("button", { name: "Desfazer" })).toBeNull();
  });

  test("approved and nothing written: the card says why, with no 'Desfazer'", async () => {
    const state = seedState();
    const first = state.approvals[0];
    if (!first) throw new Error("no approval");
    first.tool = "google_docs_docs_edit";
    first.status = "approved";
    first.result = { ok: false, text: "Someone changed this excerpt", code: "connector.excerpt_changed" };
    first.preview = {
      target: { kind: "google_doc", title: "Proposta Acme", url: LINK, account: "ana@acme.com" },
      changes: [],
    };
    const api = createFakeApi(state);
    api.approvals.googleDoc = async (_org, id) => ({ ...viewOf("pending", id), state: "not_written", marks: 0 });
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(4);
    expect(document.body.textContent).toContain(
      "Nada foi escrito: alguém mudou este trecho enquanto o pedido esperava.",
    );
    expect(screen().queryByRole("button", { name: "Desfazer" })).toBeNull();
    await click(screen().getByRole("button", { name: "Ver no documento" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    expect(panel.querySelector(".gdoc-panel__state")?.getAttribute("data-state")).toBe("not_written");
  });
});

/** The conversation with a message that links to a document. */
async function openLinked(
  available: boolean,
  body = `Montei aqui: ${LINK}`,
  { more, search = "" }: { more?: string; search?: string } = {},
) {
  const state = seedState();
  const message = state.messages.find((m) => m.channelId === ENG_ID && m.body && !m.meta?.approvalId);
  if (!message) throw new Error("no message");
  message.body = body;
  if (more)
    state.messages.push({
      ...message,
      id: "00000000-0000-4000-8000-00000000f0f1",
      body: more,
      createdAt: new Date().toISOString(),
    });
  const api = createFakeApi(state);
  const calls: string[] = [];
  let current: GoogleDocView = { ...viewOf("open", "x"), approvalId: null, marks: 0, canUndo: false };
  api.approvals.googleDocsAvailable = async () => ({ available });
  api.approvals.googleDocByLink = async (_org, documentId, tabId, channelId) => {
    expect(channelId).toBe(ENG_ID);
    calls.push(`${documentId} ${tabId}`);
    return current;
  };
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}${search}`, { api });
  await settle(4);
  return { calls, set: (v: GoogleDocView) => (current = v) };
}

describe("a Docs link in a message", () => {
  test("opens beside the conversation before any edit, then follows the edit asked on it", async () => {
    // The query library was loaded before the tests' window: it would take this for a server and never ask again.
    const server = environmentManager.isServer();
    environmentManager.setIsServer(() => false);
    // A document that just changed is asked again every 4 s.
    const nextReading = holdTimers("Interval", 4_000);
    const { calls, set } = await openLinked(true);
    // Nothing is read until the person opens it.
    expect(calls).toEqual([]);
    await click(screen().getByRole("button", { name: "Abrir ao lado" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    expect(calls).toEqual(["1DocAbcdefghij t.0"]);
    await read(panel);
    // Not asked again while the editor showed: the reading starts from the document as it is now.
    expect(calls).toHaveLength(2);
    expect(panel.querySelector(".gdoc-panel__state")?.getAttribute("data-state")).toBe("open");
    expect(within(panel).queryByRole("button", { name: "Ver o trecho" })).toBeNull();
    // Open beside, no message offers it again.
    expect(document.querySelector(".gdoc-card")).toBeNull();

    // The person is in another window (Google Docs itself, beside this one): the panel still follows.
    focusManager.setFocused(false);
    // An edit asked on it, read at the panel's next turn: marked, and the view goes to it once.
    const scrolled: string[] = [];
    const into = HTMLElement.prototype.scrollIntoView;
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    };
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return (this.matches("[data-mark]") ? { top: 900, bottom: 920 } : { top: 0, bottom: 500 }) as DOMRect;
    };
    const turn = async () => {
      await nextReading();
      await settle(4);
    };
    try {
      const pending = viewOf("pending", "a1");
      set(pending);
      await turn();
      expect(panel.querySelector(".gdoc-page mark[data-mark='pending']")?.textContent).toBe("R$ 10 mil");
      expect(scrolled).toEqual(["R$ 10 mil"]);
      // Someone writes above it: the new text shows, the excerpt keeps its element and nothing scrolls to it again.
      const mark = panel.querySelector(".gdoc-page mark");
      set({
        ...pending,
        revisionId: "rev-9",
        paragraphs: [
          { heading: "NORMAL_TEXT", bullet: false, segments: [{ text: "Aviso da Ana" }] },
          ...pending.paragraphs,
        ],
      });
      await turn();
      expect(panel.querySelector(".gdoc-page")?.textContent).toContain("Aviso da Ana");
      expect(panel.querySelector(".gdoc-page mark")).toBe(mark);
      expect(scrolled).toHaveLength(1);
      await click(within(panel).getByRole("button", { name: "Ver o trecho" }));
      expect(scrolled).toHaveLength(2);
    } finally {
      focusManager.setFocused(undefined);
      environmentManager.setIsServer(() => server);
      HTMLElement.prototype.scrollIntoView = into;
      HTMLElement.prototype.getBoundingClientRect = rect;
    }
  });

  test("on a phone it stays only a link for who has no Google Docs account to read with", async () => {
    const phone = spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("max-width"),
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    try {
      await openLinked(false);
      expect(document.body.textContent).toContain("Montei aqui");
      expect(screen().queryByRole("button", { name: "Abrir ao lado" })).toBeNull();
      cleanup();
      // With one, it opens on our reading: Google's editor in a phone's browser is unproven.
      await openLinked(true);
      await click(screen().getByRole("button", { name: "Abrir ao lado" }));
      const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
      expect(panel.querySelector(".gdoc-page")?.textContent).toContain("Proposta");
      expect(panel.querySelector("iframe")).toBeNull();
      expect(within(panel).queryByRole("button", { name: "Voltar ao editor do Google" })).toBeNull();
    } finally {
      phone.mockRestore();
    }
  });
});

describe("Google's own editor beside the conversation, in a browser on a computer", () => {
  afterEach(() => localStorage.removeItem(STORAGE_KEYS.googleAccounts));
  const frameOf = (panel: HTMLElement) => panel.querySelector<HTMLIFrameElement>("iframe.gdoc-editor__frame");

  test("an edit's card opens the document in it, and nothing asked, undone or read there loads it again", async () => {
    const { card, id, calls } = await openDocCard("approved");
    await click(within(card).getByRole("button", { name: "Ver no documento" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    const frame = frameOf(panel);
    expect(frame?.getAttribute("src")).toBe(
      "https://docs.google.com/document/d/1DocAbcdefghij/edit?tab=t.0&authuser=0",
    );
    // The words of a color belong to our reading: here, only that it went through.
    expect(panel.querySelector(".gdoc-panel__state")?.textContent).toContain(
      "A mudança aprovada já está no documento.",
    );
    expect(
      within(panel)
        .getByRole("link", { name: /Abrir no Google Docs/ })
        .getAttribute("href"),
    ).toBe(LINK);

    // Our reading and back: hidden meanwhile, the same frame.
    await read(panel);
    expect(panel.querySelector(".gdoc-page mark[data-mark='changed']")?.textContent).toBe("R$ 12 mil");
    expect(panel.querySelector(".gdoc-editor")?.hasAttribute("hidden")).toBe(true);
    await click(within(panel).getByRole("button", { name: "Voltar ao editor do Google" }));
    expect(panel.querySelector(".gdoc-editor")?.hasAttribute("hidden")).toBe(false);
    expect(frameOf(panel)).toBe(frame);

    // Undone from its card, with the panel already open: the check, then the same frame.
    await click(within(card).getByRole("button", { name: "Desfazer" }));
    await click(within(panel).getByRole("button", { name: "Desfazer agora" }));
    expect(calls).toContain(`undo ${id}`);
    expect(panel.querySelector(".gdoc-panel__state")?.getAttribute("data-state")).toBe("undone");
    expect(frameOf(panel)).toBe(frame);
    expect(frame?.isConnected).toBe(true);
  });

  test("'Expandir' takes the conversation's place and gives it back, by its button or Esc, with the same frame", async () => {
    const { card } = await openDocCard("pending");
    await click(within(card).getByRole("button", { name: "Ver no documento" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    const frame = frameOf(panel);
    const wide = () => panel.classList.contains("gdoc-panel--expanded");
    const esc = () =>
      act(async () => {
        fireEvent.keyDown(document.body, { key: "Escape" });
      });
    expect(wide()).toBe(false);
    await click(within(panel).getByRole("button", { name: "Expandir" }));
    expect(wide()).toBe(true);
    await click(within(panel).getByRole("button", { name: "Voltar ao lado da conversa" }));
    expect(wide()).toBe(false);
    // Esc goes back beside the conversation first, and only then closes.
    await click(within(panel).getByRole("button", { name: "Expandir" }));
    await esc();
    expect(wide()).toBe(false);
    expect(panel.isConnected).toBe(true);
    // The card that decides is under it: its news leads back to it.
    await click(within(panel).getByRole("button", { name: "Expandir" }));
    await click(within(panel).getByRole("button", { name: "Ver o cartão" }));
    expect(wide()).toBe(false);
    expect(frameOf(panel)).toBe(frame);
    expect(frame?.isConnected).toBe(true);
    await esc();
    expect(screen().queryByRole("complementary", { name: "Documento: Proposta Acme" })).toBeNull();
  });

  test("the news that it went through goes by itself; its undo stays", async () => {
    const { card } = await openDocCard("approved");
    const sealTime = holdTimers("Timeout", SEAL_MS);
    await click(within(card).getByRole("button", { name: "Ver no documento" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    expect(panel.querySelector(".gdoc-seal")?.getAttribute("data-state")).toBe("applied");
    await sealTime();
    expect(panel.querySelector(".gdoc-seal")).toBeNull();
    expect(within(panel).getByRole("button", { name: "Desfazer" })).toBeTruthy();
  });

  test("a spreadsheet opens with no Google Docs account connected here, as the account the person picked", async () => {
    const sheet = "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit?gid=7#gid=7";
    localStorage.setItem(STORAGE_KEYS.googleAccounts, JSON.stringify({ last: 0, files: [["1PlanilhaAbcdef", 1]] }));
    const { calls } = await openLinked(false, `Os números: ${sheet}`);
    await click(screen().getByRole("button", { name: "Abrir ao lado" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Planilha do Google" });
    const first = frameOf(panel);
    expect(first?.getAttribute("src")).toBe(
      "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit?authuser=1#gid=7",
    );
    // Google's editor only: our server has no reading of a spreadsheet, and asks nothing.
    expect(calls).toEqual([]);
    // Nor what was asked on it: agents edit documents only by excerpt.
    expect(within(panel).queryByRole("button", { name: "Alterações" })).toBeNull();
    expect(
      within(panel)
        .getByRole("link", { name: /Abrir no Google Planilhas/ })
        .getAttribute("href"),
    ).toBe(sheet);
    // Loading it again is only by hand.
    await click(within(panel).getByRole("button", { name: "Carregar o editor de novo" }));
    expect(frameOf(panel)).not.toBe(first);
    expect(frameOf(panel)?.getAttribute("src")).toBe(first?.getAttribute("src") ?? "");
  });

  test("a link to another sheet of the open file is offered, and moves the same frame there", async () => {
    const sheet = "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit";
    await openLinked(false, `A planilha: ${sheet}`, { more: `A outra aba: ${sheet}#gid=869` });
    const [first] = screen().getAllByRole("button", { name: "Abrir ao lado" });
    if (!first) throw new Error("no card");
    await click(first);
    const panel = screen().getByRole("complementary", { name: "Documento: Planilha do Google" });
    const frame = frameOf(panel);
    // The one that names a sheet is still offered; the open one isn't.
    await click(screen().getByRole("button", { name: "Abrir ao lado" }));
    expect(frameOf(panel)).toBe(frame);
    expect(frame?.getAttribute("src")).toBe(
      "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit?authuser=0#gid=869",
    );
    expect(screen().queryByRole("button", { name: "Abrir ao lado" })).toBeNull();
  });

  test("under an agent's page the file isn't in sight: it is offered, and opening it takes that page's place", async () => {
    const sheet = "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit";
    await openLinked(false, `A planilha: ${sheet}`, { search: `?agent=${ADA_ID}` });
    const agents = () => document.querySelectorAll(".thread-panel:not(.gdoc-panel)").length;
    expect(agents()).toBe(1);
    await click(screen().getByRole("button", { name: "Abrir ao lado" }));
    expect(screen().getByRole("complementary", { name: "Documento: Planilha do Google" })).toBeTruthy();
    expect(agents()).toBe(0);
    expect(screen().queryByRole("button", { name: "Abrir ao lado" })).toBeNull();
  });

  test("a document read here, then a spreadsheet: our reading isn't offered for what our server can't read", async () => {
    const sheet = "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit";
    await openLinked(true, `A proposta: ${LINK} e os números: ${sheet}`);
    const [doc, numbers] = screen().getAllByRole("button", { name: "Abrir ao lado" });
    if (!doc || !numbers) throw new Error("no cards");
    await click(doc);
    const offered = async () => {
      const accounts = screen().getByRole("combobox", { name: "Conta do Google que abre o arquivo" });
      await click(accounts);
      const text = screen().queryByRole("option", { name: new RegExp(TEXT) });
      await act(async () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
      return text !== null;
    };
    expect(await offered()).toBe(true);
    // Open files stay in tabs after switching. Closing a tab offers its link again.
    expect(screen().getAllByRole("button", { name: "Abrir ao lado" })).toEqual([numbers]);
    await click(numbers);
    expect(screen().getAllByRole("button", { name: "Abrir ao lado" })).toHaveLength(1);
    const tabs = within(screen().getByRole("tablist", { name: /Arquivos abertos/i }));
    expect(tabs.getAllByRole("tab")).toHaveLength(2);
    expect(tabs.getByRole("tab", { selected: true }).textContent).toContain("Planilha");
    expect(await offered()).toBe(false);
    await click(screen().getByRole("button", { name: /Fechar .*Planilha/ }));
    expect(screen().getAllByRole("button", { name: "Abrir ao lado" })).toHaveLength(1);
    expect(await offered()).toBe(true);
  });
});

describe("Aprovar sempre neste documento", () => {
  test("its card offers it by name, and pressing it approves for good", async () => {
    const state = seedState();
    const first = state.approvals[0];
    if (!first) throw new Error("no approval");
    first.tool = "google_docs_docs_edit";
    first.approveAlways = { tool: "docs_edit", actions: ["google-doc:1DocAbcdefghij"] };
    const api = createFakeApi(state);
    const approved: unknown[] = [];
    const approve = api.approvals.approve;
    api.approvals.approve = (...args) => {
      approved.push([args[1], args[3]]);
      return approve(...args);
    };
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(4);
    const card = screen().getByRole("group", { name: "Pedido de autorização" });
    await click(within(card).getByRole("button", { name: "Aprovar sempre neste documento" }));
    expect(approved).toEqual([[first.id, true]]);
  });

  test("the card says the alignment and the space a new block comes with", async () => {
    const { card } = await openDocCard("pending", (_state, approval) => {
      const text = { lead: "Ficamos à disposição.", text: "\nAtenciosamente,", tail: "" };
      approval.preview = {
        target: { kind: "google_doc", title: "Proposta Acme", url: LINK, account: null },
        changes: [
          {
            kind: "insert",
            before: { ...text, text: "" },
            after: text,
            format: { alignment: "END", spaceBefore: 24, spaceAfter: null },
          },
        ],
      };
    });
    expect(card.textContent).toContain(
      "alinhado à direita, 24 pt de espaço antes, espaço depois como no estilo do documento",
    );
  });

  test("a change it let in: its card says the before and after, and the panel has the agent ask again", async () => {
    const { card } = await openDocCard("approved", (state, approval) => {
      approval.ruleId = "rule-1";
      const rule = (id: string, document: string) => ({
        id,
        connectionId: "c1",
        server: "Google Docs",
        tool: "docs_edit",
        toolLabel: "docs_edit",
        action: `google-doc:${document}`,
        createdByUserId: null,
        createdAt: new Date().toISOString(),
      });
      state.approvalRules = {
        [approval.agentId]: [rule("rule-1", "1DocAbcdefghij"), rule("rule-2", "1OutroDocumento")],
      };
    });
    expect(card.textContent).toContain("Aprovado sempre neste documento");
    expect(card.textContent).toContain("R$ 10 mil");
    expect(card.textContent).toContain("R$ 12 mil");
    expect(within(card).getByRole("button", { name: "Desfazer" })).toBeTruthy();
    await click(within(card).getByRole("button", { name: "Ver no documento" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    // Only this document's rule.
    expect(within(panel).getAllByText(/muda este documento sem pedir/)).toHaveLength(1);
    await click(within(panel).getByRole("button", { name: "Voltar a pedir" }));
    expect(within(panel).queryByText(/muda este documento sem pedir/)).toBeNull();
  });
});

describe("Alterações", () => {
  const change = (was: string, now: string): GoogleDocAction["change"] => ({
    kind: was && now ? "replace" : now ? "insert" : "delete",
    before: { lead: "Antes dele ", text: was, tail: " depois dele" },
    after: { lead: "Antes dele ", text: now, tail: " depois dele" },
  });
  const action = (index: number, was: string, now: string, more: Partial<GoogleDocAction> = {}): GoogleDocAction => ({
    id: `e1:${index}`,
    approvalId: "a1",
    editId: "e1",
    index,
    change: change(was, now),
    state: "done",
    settledAt: null,
    canWithdraw: true,
    canRedo: false,
    together: [],
    ...more,
  });

  /** The panel with its list open, over the API's answers. */
  async function openList(actions: GoogleDocAction[], more: Partial<GoogleDocRequests> = {}) {
    const state = seedState();
    const message = state.messages.find((m) => m.channelId === ENG_ID && m.body && !m.meta?.approvalId);
    if (!message) throw new Error("no message");
    message.body = `Montei aqui: ${LINK}`;
    const api = createFakeApi(state);
    let list: GoogleDocRequests = {
      documentId: "1DocAbcdefghij",
      unread: false,
      requests: [
        {
          id: "run-1",
          asked: { messageId: "m1", text: "Ajusta o valor e o prazo", by: "Ana" },
          why: null,
          agent: { id: "ag1", name: "Doug" },
          at: new Date().toISOString(),
          actions,
        },
      ],
      ...more,
    };
    const withdrawn: unknown[] = [];
    api.approvals.googleDocsAvailable = async () => ({ available: true });
    api.approvals.googleDocByLink = async () => ({ ...viewOf("open", "x"), approvalId: null, marks: 0 });
    api.approvals.googleDocRequests = async (_org, documentId, channelId) => {
      expect([documentId, channelId]).toEqual(["1DocAbcdefghij", ENG_ID]);
      return list;
    };
    api.approvals.withdrawGoogleDocActions = async (_org, _doc, channelId, what) => {
      withdrawn.push([channelId, what]);
      list = {
        ...list,
        requests: list.requests.map((r) => ({
          ...r,
          actions: r.actions.map((a) =>
            what.actions.includes(a.index) ? { ...a, state: "withdrawn" as const, canWithdraw: false } : a,
          ),
        })),
      };
      return list;
    };
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(4);
    await click(screen().getByRole("button", { name: "Abrir ao lado" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    const frame = panel.querySelector<HTMLIFrameElement>("iframe.gdoc-editor__frame");
    await click(within(panel).getByRole("button", { name: "Alterações" }));
    return { api, panel, frame, withdrawn, list: within(panel).getByRole("complementary", { name: "Alterações" }) };
  }

  describe("Alterar trecho", () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    afterEach(() => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    });
    const passage = "📌 Início\n“Preço”  e prazo\nSegunda linha\nFim do prazo.";
    async function select(text: string | null, asking?: Promise<void>) {
      let reads = 0;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: async () => {
            reads++;
            await asking;
            if (text === null) throw new Error("denied");
            return text;
          },
        },
      });
      const { api, panel, frame } = await openList([]);
      const src = frame?.getAttribute("src");
      const lookups: unknown[] = [];
      const sent: unknown[] = [];
      api.approvals.googleDocPassages = async (...args) => {
        lookups.push(args);
        return {
          connectionId: "google",
          revisionId: "rev-4",
          agents: [
            { id: "dev", name: "Doug" },
            { id: "other", name: "Ana" },
          ],
          tabs: [{ id: "t.0", title: "", blocks: [{ start: 1, text: passage }] }],
        };
      };
      api.approvals.askGoogleDocPassage = async (...args) => {
        sent.push(args);
        return { messageId: "m2" };
      };
      expect(reads).toBe(0);
      await click(within(panel).getByRole("button", { name: "Alterar trecho" }));
      expect(reads).toBe(1);
      const drawer = within(panel).getByRole("complementary", { name: "Alterar trecho" });
      const same = () => {
        expect(frame).toBeTruthy();
        expect(panel.querySelector("iframe")).toBe(frame);
        expect(frame?.getAttribute("src")).toBe(src);
        expect(reads).toBe(1);
      };
      const submit = async (expected: string) => {
        expect(panel.contains(drawer)).toBe(true);
        const field = within(drawer).getByRole("textbox", { name: "O que mudar?" });
        fireEvent.change(field, {
          target: { value: "Encurte" },
        });
        expect(within(drawer).getByRole("textbox", { name: "O que mudar?" })).toBe(field);
        await click(within(drawer).getByRole("button", { name: "Enviar" }));
        const start = passage.lastIndexOf(expected) + 1;
        expect(sent).toEqual([
          [
            ORG_ID,
            "1DocAbcdefghij",
            ENG_ID,
            {
              agentId: "dev",
              connectionId: "google",
              revisionId: "rev-4",
              tabId: "t.0",
              start,
              end: start + expected.length,
              note: "Encurte",
            },
          ],
        ]);
        same();
      };
      return { same, submit, sent, drawer, lookups };
    }
    test("one match across paragraphs with copied bullets, quotes and spaces", async () => {
      const { drawer, submit } = await select('•\u00a0"Preço" e prazo\r\n  2.\tSegunda linha');
      expect(drawer.querySelector("mark")?.textContent).toBe("“Preço”  e prazo\nSegunda linha");
      expect(drawer.textContent).toContain("Fim do prazo");
      await submit("“Preço”  e prazo\nSegunda linha");
    });
    test("a numbered marker with NBSP selects one passage and defaults to the first editor", async () => {
      const { drawer, submit } = await select("2.\u00a0Segunda linha");
      expect(drawer.textContent).toContain("Doug");
      await submit("Segunda linha");
    });
    test("repeated text waits for an explicit choice", async () => {
      const { drawer, submit } = await select("prazo");
      const options = within(drawer).getAllByRole("radio");
      expect(options).toHaveLength(2);
      expect(within(drawer).queryByRole("textbox")).toBeNull();
      await click(options[1] as HTMLElement);
      await submit("prazo");
    });
    test("foreign clipboard data is never sent, shown or kept", async () => {
      const foreign = "outside text never sent";
      const { same, drawer, sent, lookups } = await select(foreign);
      expect(lookups).toEqual([[ORG_ID, "1DocAbcdefghij", ENG_ID]]);
      expect(sent).toEqual([]);
      expect(drawer.textContent).toContain("Não encontrei esse trecho");
      expect(drawer.innerHTML).not.toContain(foreign);
      expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(foreign);
      same();
    });
    test("denied clipboard shows an empty paste field", async () => {
      const { drawer, submit, lookups } = await select(null);
      expect(lookups).toEqual([]);
      const paste = within(drawer).getByRole("textbox", { name: /Cole aqui/ });
      fireEvent.change(paste, { target: { value: "Segunda linha" } });
      await click(within(drawer).getByRole("button", { name: "Localizar trecho" }));
      await submit("Segunda linha");
    });
    // The browser's question leaves `readText()` pending for as long as the person takes to answer it.
    const asked = () => act(async () => void (await new Promise((done) => setTimeout(done, ASKING_MS + 50))));
    test("while the browser asks for the clipboard: says so, and pasting works without an answer", async () => {
      let allow = () => {};
      const { drawer, submit, lookups } = await select("prazo", new Promise((done) => (allow = done)));
      await asked();
      expect(drawer.textContent).toContain("clique em Permitir");
      expect(drawer.textContent).not.toContain("Abrindo o documento");
      expect(lookups).toEqual([]);
      const paste = within(drawer).getByRole("textbox", { name: /Cole aqui/ });
      fireEvent.change(paste, { target: { value: "Segunda linha" } });
      await click(within(drawer).getByRole("button", { name: "Localizar trecho" }));
      // Allowed only now: what was pasted stays.
      await act(async () => allow());
      expect(lookups).toHaveLength(1);
      await submit("Segunda linha");
    });
    test("allowed after the question: goes on by itself with what was copied", async () => {
      let allow = () => {};
      const { drawer, submit } = await select("Segunda linha", new Promise((done) => (allow = done)));
      await asked();
      await act(async () => allow());
      await settle(4);
      expect(drawer.textContent).not.toContain("clique em Permitir");
      await submit("Segunda linha");
    });
  });

  test("Retirar refused after typing offers Refazer in the same frame", async () => {
    const { api, panel, frame, list } = await openList([action(0, "30 dias", "45 dias", { canRedo: true })]);
    const src = frame?.getAttribute("src");
    expect(frame).toBeTruthy();
    const sent: unknown[] = [];
    api.approvals.withdrawGoogleDocActions = async () => {
      throw new ApiError(409, "connector.excerpt_changed", "changed");
    };
    api.approvals.redoGoogleDocAction = async (...args) => {
      sent.push(args);
      return { messageId: "m2" };
    };
    await click(within(list).getByRole("button", { name: /45 dias/ }));
    await click(within(list).getByRole("button", { name: "Retirar" }));
    expect(within(list).getByRole("alert")).toBeTruthy();
    fireEvent.change(within(list).getByRole("textbox", { name: "O que mudar?" }), { target: { value: "Por extenso" } });
    await click(within(list).getByRole("button", { name: "Enviar" }));
    expect(sent).toEqual([
      [ORG_ID, "1DocAbcdefghij", ENG_ID, { editId: "e1", actionIndex: 0, note: "Por extenso", kind: "document" }],
    ]);
    expect(panel.querySelector("iframe")).toBe(frame);
    expect(frame?.getAttribute("src")).toBe(src);
  });

  test("opens beside Google's editor, which stays as it was, and puts back one action", async () => {
    const { panel, frame, list, withdrawn } = await openList([
      action(0, "R$ 10 mil", "R$ 12 mil"),
      action(1, "", "Assinatura da Ana"),
    ]);
    expect(panel.querySelector(".gdoc-editor")?.hasAttribute("hidden")).toBe(false);
    expect(list.textContent).toContain("Ajusta o valor e o prazo");
    expect(list.textContent).toContain("Doug · ");
    expect(list.querySelectorAll(".gdoc-request__face .ac-avatar--agent")).toHaveLength(1);
    const line = within(list).getByRole("button", { name: "Trocou “R$ 10 mil” por “R$ 12 mil”" });
    expect(within(list).getByRole("button", { name: "Incluiu “Assinatura da Ana”" })).toBeTruthy();
    // Nothing goes back before its text is in sight.
    expect(within(list).queryByRole("button", { name: "Retirar" })).toBeNull();
    await click(line);
    expect(list.querySelector(".rq-diff__mark[data-mark='old']")?.textContent).toBe("R$ 10 mil");
    await click(within(list).getByRole("button", { name: "Retirar" }));
    expect(withdrawn).toEqual([[ENG_ID, { editId: "e1", actions: [0], kind: "document" }]]);
    expect(list.textContent).toContain("Retirada");
    expect(within(list).queryByRole("button", { name: "Retirar" })).toBeNull();
    expect(document.body.textContent).toContain("Ação retirada. O resto do documento ficou como estava.");
    // Closed by Esc, and all along the same frame.
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    expect(within(panel).queryByRole("complementary", { name: "Alterações" })).toBeNull();
    expect(panel.isConnected).toBe(true);
    expect(panel.querySelector("iframe.gdoc-editor__frame")).toBe(frame);
  });

  test("two that touch: said which, and they go back together", async () => {
    const { list, withdrawn } = await openList([
      action(0, "dez mil", "doze mil", { together: [1] }),
      action(1, " reais", "", { together: [0] }),
    ]);
    await click(within(list).getByRole("button", { name: /Trocou/ }));
    expect(within(list).getByRole("note").textContent).toContain("Tirou “reais”");
    expect(within(list).queryByRole("button", { name: "Retirar" })).toBeNull();
    await click(within(list).getByRole("button", { name: "Retirar as 2 juntas" }));
    expect(withdrawn).toEqual([[ENG_ID, { editId: "e1", actions: [0, 1], kind: "document" }]]);
  });

  test("changed since, waiting, not applied or someone else's to decide: says why, with nothing to press", async () => {
    const { list } = await openList([
      action(0, "a", "b", { state: "changed", canWithdraw: false }),
      action(1, "c", "d", { state: "waiting", editId: null, canWithdraw: false }),
      action(2, "e", "f", { state: "not_applied", editId: null, canWithdraw: false }),
      action(3, "g", "h", { canWithdraw: false }),
    ]);
    const says = async (name: string, words: string) => {
      await click(within(list).getByRole("button", { name: new RegExp(name) }));
      expect(list.querySelector(".gdoc-action__why")?.textContent).toContain(words);
      expect(within(list).queryByRole("button", { name: "Retirar" })).toBeNull();
    };
    await says("Trocou “a”", "Alguém mudou este trecho depois");
    await says("Trocar “c”.*Aguardando aprovação", "espera sua decisão");
    await says("Trocar “e”.*Não aplicada", "Nada disso foi escrito");
    await says("Trocou “g”", "Só quem podia aprovar");
  });

  describe("of a presentation", () => {
    const deck = "https://docs.google.com/presentation/d/1DeckAbcdefghij/edit";
    const part = (text: string) => ({ lead: "", text, tail: "" });
    const title: GoogleDocAction["change"] = {
      kind: "replace",
      before: part("Título velho"),
      after: part("Título novo"),
      slide: { number: 1, what: "text", role: "TITLE", pageId: "pageTitle" },
    };
    const gone: GoogleDocAction["change"] = {
      kind: "delete",
      before: part("Texto do slide que saiu"),
      after: part(""),
      slide: { number: 3, what: "slide_removed", role: null },
    };
    const seeded = (status: "pending" | "approved", state = seedState()) => {
      const first = state.approvals[0];
      if (!first) throw new Error("no approval");
      first.tool = "google_slides_slides_edit";
      first.status = status;
      first.preview = {
        target: { kind: "google_slides", title: "Plano 2027", url: deck, account: "ana@acme.com" },
        changes: [title, gone],
      };
      return createFakeApi(state);
    };

    test("its card says what changes on each slide, and opens the presentation beside it", async () => {
      await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: seeded("pending") });
      await settle(4);
      const card = screen().getByRole("group", { name: "Pedido de autorização" });
      const labels = [...card.querySelectorAll(".rq-change__label")].map((l) => l.textContent);
      expect(labels).toEqual([expect.stringMatching(/^Slide 1 · /), "Slide 3 · slide retirado"]);
      expect(card.textContent).toContain("Título velho");
      expect(card.textContent).toContain("Texto do slide que saiu");
      await click(within(card).getByRole("button", { name: "Ver na apresentação" }));
      const panel = screen().getByRole("complementary", { name: "Documento: Plano 2027" });
      expect(panel.querySelector("iframe.gdoc-editor__frame")?.getAttribute("src")).toContain("/presentation/d/");
    });

    test("'Aprovar sempre nesta apresentação': its button, its outcome, and the panel has the agent ask again", async () => {
      const waiting = seedState();
      const offered = waiting.approvals[0];
      if (!offered) throw new Error("no approval");
      offered.approveAlways = { tool: "slides_edit", actions: ["google-slides:1DeckAbcdefghij"] };
      await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: seeded("pending", waiting) });
      await settle(4);
      const card = screen().getByRole("group", { name: "Pedido de autorização" });
      expect(within(card).getByRole("button", { name: "Aprovar sempre nesta apresentação" })).toBeTruthy();
      cleanup();

      const state = seedState();
      const first = state.approvals[0];
      if (!first) throw new Error("no approval");
      first.ruleId = "rule-1";
      const rule = (id: string, action: string) => ({
        id,
        connectionId: "c1",
        server: "Google Slides",
        tool: "slides_edit",
        toolLabel: "slides_edit",
        action,
        createdByUserId: null,
        createdAt: new Date().toISOString(),
      });
      state.approvalRules = {
        [first.agentId]: [
          rule("rule-1", "google-slides:1DeckAbcdefghij"),
          rule("rule-2", "google-slides:1OutraApresentacao"),
          rule("rule-3", "google-doc:1DeckAbcdefghij"),
        ],
      };
      await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: seeded("approved", state) });
      await settle(4);
      expect(document.body.textContent).toContain("Aprovado sempre nesta apresentação");
      await click(screen().getByRole("button", { name: "Ver alterações" }));
      const panel = screen().getByRole("complementary", { name: "Documento: Plano 2027" });
      expect(within(panel).getAllByText(/muda esta apresentação sem pedir/)).toHaveLength(1);
      await click(within(panel).getByRole("button", { name: "Voltar a pedir" }));
      expect(within(panel).queryByText(/sem pedir/)).toBeNull();
    });

    test("done: 'Ver alterações' opens its list, which puts back what can go back and says what can't", async () => {
      const api = seeded("approved");
      const asked: unknown[] = [];
      const request = (actions: GoogleDocAction[]): GoogleDocRequests => ({
        documentId: "1DeckAbcdefghij",
        unread: false,
        requests: [{ id: "r1", asked: null, why: null, agent: null, at: new Date().toISOString(), actions }],
      });
      const actions = [
        action(0, "", "", { change: title }),
        action(1, "", "", { change: gone, canWithdraw: false, noWayBack: true }),
      ];
      api.approvals.googleDocRequests = async (_org, id, _channel, kind) => {
        asked.push([id, kind]);
        return request(actions);
      };
      api.approvals.withdrawGoogleDocActions = async (_org, id, _channel, what) => {
        asked.push([id, what]);
        return request(actions.map((a) => (a.index ? a : { ...a, state: "withdrawn", canWithdraw: false })));
      };
      await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
      await settle(4);
      await click(screen().getByRole("button", { name: "Ver alterações" }));
      const panel = screen().getByRole("complementary", { name: "Documento: Plano 2027" });
      const list = within(panel).getByRole("complementary", { name: "Alterações" });
      expect(asked).toEqual([["1DeckAbcdefghij", "presentation"]]);
      await click(within(list).getByRole("button", { name: "Slide 3 · slide retirado: “Texto do slide que saiu”" }));
      expect(list.textContent).toContain("Esta não dá para retirar por aqui.");
      expect(within(list).queryByRole("button", { name: "Retirar" })).toBeNull();
      await click(within(list).getByRole("button", { name: "Slide 1: Trocou “Título velho” por “Título novo”" }));
      await click(within(list).getByRole("button", { name: "Ver o trecho" }));
      expect(panel.querySelector("iframe")?.getAttribute("src")).toEndWith("#slide=id.pageTitle");
      expect(asked).toEqual([["1DeckAbcdefghij", "presentation"]]);
      await click(within(panel).getByRole("button", { name: "Alterações" }));
      const reopened = within(panel).getByRole("complementary", { name: "Alterações" });
      await click(within(reopened).getByRole("button", { name: "Retirar" }));
      expect(asked).toContainEqual(["1DeckAbcdefghij", { editId: "e1", actions: [0], kind: "presentation" }]);
      expect(reopened.textContent).toContain("Retirada");
    });
  });

  test("nothing asked yet: says so", async () => {
    const { list } = await openList([], { requests: [] });
    expect(list.textContent).toContain("Nenhum pedido neste documento nesta conversa ainda.");
  });
});

describe("single top bar and spreadsheet file rules", () => {
  test("hides the duplicate title in Google's editor, shows it in reading mode, and merges tabs with actions", async () => {
    const sheet = "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit";
    await openLinked(true, `A proposta: ${LINK} e a planilha: ${sheet}`);
    const [docBtn, sheetBtn] = screen().getAllByRole("button", { name: "Abrir ao lado" });
    if (!docBtn || !sheetBtn) throw new Error("no cards");

    await click(docBtn);
    const panel = screen().getByRole("complementary", { name: "Documento: Proposta Acme" });
    expect(panel.querySelector("h2.gdoc-head__title")).toBeNull();
    expect(within(panel).getByRole("button", { name: "Alterações" })).toBeTruthy();

    await read(panel);
    expect(panel.querySelector("h2.gdoc-head__title")?.textContent).toBe("Proposta Acme");
    await click(within(panel).getByRole("button", { name: "Voltar ao editor do Google" }));
    expect(panel.querySelector("h2.gdoc-head__title")).toBeNull();

    await click(sheetBtn);
    expect(panel.querySelector(".gdoc-bar")).toBeTruthy();
    expect(panel.querySelectorAll(".gdoc-head")).toHaveLength(0);
    const barTools = panel.querySelector(".gdoc-bar__tools");
    expect(barTools).toBeTruthy();
    expect(within(barTools as HTMLElement).queryByRole("button", { name: "Alterações" })).toBeNull();

    const tabs = within(panel.querySelector(".gdoc-tabs") as HTMLElement).getAllByRole("tab");
    await click(tabs[0] as HTMLElement);
    expect(within(barTools as HTMLElement).getByRole("button", { name: "Alterações" })).toBeTruthy();
  });

  test("spreadsheet file rule asks to pick an account when two are connected, then toggles approval", async () => {
    const sheet = "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit";
    const state = seedState();
    const message = state.messages.find((m) => m.channelId === ENG_ID && m.body && !m.meta?.approvalId);
    if (!message) throw new Error("no message");
    message.body = `Planilha: ${sheet}`;
    const api = createFakeApi(state);
    const accounts = [
      { id: "00000000-0000-4000-8000-000000000011", label: "conta-a@example.com" },
      { id: "00000000-0000-4000-8000-000000000022", label: "conta-b@example.com" },
    ];
    const enabledByAccount = new Map<string, boolean>();
    api.approvals.googleDocsAvailable = async () => ({ available: false });
    api.approvals.googleFileEditRule = async (_org, _fileId, _channel, kind, enabled, connectionId) => {
      expect(kind).toBe("spreadsheets");
      if (!connectionId) return { enabled: false, canChange: false, accounts };
      if (enabled !== undefined) enabledByAccount.set(connectionId, enabled);
      return { enabled: enabledByAccount.get(connectionId) ?? false, canChange: true, accounts };
    };
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(4);
    await click(screen().getByRole("button", { name: "Abrir ao lado" }));
    const panel = screen().getByRole("complementary", { name: "Documento: Planilha do Google" });
    expect(within(panel).queryByRole("button", { name: "Aprovar sempre neste arquivo" })).toBeNull();
    const select = within(panel).getByRole("combobox", { name: "Conta do Google Sheets" });
    await click(select);
    await click(screen().getByRole("option", { name: "conta-a@example.com" }));
    await click(within(panel).getByRole("button", { name: "Aprovar sempre neste arquivo" }));
    expect(within(panel).getByRole("button", { name: "Voltar a pedir aprovação" })).toBeTruthy();
    await click(within(panel).getByRole("button", { name: "Voltar a pedir aprovação" }));
    expect(within(panel).getByRole("button", { name: "Aprovar sempre neste arquivo" })).toBeTruthy();
  });

  test("open-beside chip follows the active tab, attaches googleFile on send, and detaches on dismiss", async () => {
    const sheet = "https://docs.google.com/spreadsheets/d/1PlanilhaAbcdef/edit";
    const state = seedState();
    const message = state.messages.find((m) => m.channelId === ENG_ID && m.body && !m.meta?.approvalId);
    if (!message) throw new Error("no message");
    message.body = `Arquivos: ${LINK} e ${sheet}`;
    const api = createFakeApi(state);
    api.approvals.googleDocsAvailable = async () => ({ available: true });
    api.approvals.googleDocByLink = async () => ({ ...viewOf("open", "x"), approvalId: null, marks: 0 });
    const posted: unknown[] = [];
    const origPost = api.chat.post;
    api.chat.post = async (orgId, channelId, input) => {
      posted.push(input);
      return origPost(orgId, channelId, input);
    };
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(4);
    const [docBtn, sheetBtn] = screen().getAllByRole("button", { name: "Abrir ao lado" });
    if (!docBtn || !sheetBtn) throw new Error("no cards");

    await click(docBtn);
    expect(document.querySelector(".gdoc-open-chip")?.textContent).toContain("Aberto ao lado:");
    expect(document.querySelector(".gdoc-open-chip")?.textContent).toContain("Proposta Acme");

    // Switching tabs updates the composer chip automatically.
    await click(sheetBtn);
    expect(document.querySelector(".gdoc-open-chip")?.textContent).toContain("Planilha do Google");

    const box = screen().getByPlaceholderText("Fale com eng");
    fireEvent.change(box, { target: { value: "Soma a coluna A" } });
    await click(screen().getByRole("button", { name: "Enviar" }));
    expect(posted.at(-1)).toMatchObject({
      body: "Soma a coluna A",
      googleFile: { url: sheet, title: "Planilha do Google" },
    });
    expect(document.querySelector(".gdoc-msg-ctx")?.textContent).toContain("Planilha do Google");

    // Clicking × detaches the open file so the next message sends without googleFile.
    await click(screen().getByRole("button", { name: "Não referenciar este arquivo nesta mensagem" }));
    expect(document.querySelector(".gdoc-open-chip")).toBeNull();
    fireEvent.change(screen().getByPlaceholderText("Fale com eng"), { target: { value: "Outro assunto" } });
    await click(screen().getByRole("button", { name: "Enviar" }));
    expect((posted.at(-1) as { googleFile?: unknown }).googleFile).toBeUndefined();
  });
});
