import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReview } from "@dougbot/client";
import { array, bool, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { shownNotes } from "../src/pages/ReviewPreview";
import { createFakeApi, ENG_ID, ORG_ID, seedLegacyState } from "./fake-api";
import { onScreen, renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const VIDEO = "11111111-2222-4333-8444-555555555551";
const PIECE = "11111111-2222-4333-8444-555555555552";
const DONE = "11111111-2222-4333-8444-555555555553";
const note = (n: Partial<VideoReview["notes"][number]>): VideoReview["notes"][number] => ({
  id: crypto.randomUUID(),
  version: 3,
  atMs: null,
  endMs: null,
  page: null,
  kind: null,
  x: null,
  y: null,
  body: "",
  attachments: [],
  voice: false,
  author: { id: "u-walter", name: "Walter" },
  sent: false,
  createdAt: new Date().toISOString(),
  ...n,
});
const review = (over: Partial<VideoReview>): VideoReview => ({
  id: VIDEO,
  medium: "video",
  title: "Vista Mar",
  client: "Vento Sul",
  status: "in_review",
  version: 3,
  artifactId: "v3",
  cover: null,
  agent: { id: "agent-1", name: "SONY", handle: "sony" },
  channelId: ENG_ID,
  threadId: null,
  openNotes: 1,
  updatedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  brief: "",
  links: [],
  versions: [
    { version: 2, artifactId: "v2", note: "", light: false, pages: [], source: false, editedBy: null, createdAt: "" },
    { version: 3, artifactId: "v3", note: "", light: false, pages: [], source: false, editedBy: null, createdAt: "" },
  ],
  notes: [
    note({ atMs: 31_000, body: "Trocar a música", author: { id: "c1", name: "Cliente" }, fromClient: true }),
    note({ version: 2, atMs: 11_000, body: "Logo maior no começo", sent: true }),
  ],
  decidedBy: null,
  decidedAt: null,
  ...over,
});

const go = async (path = `/org/${ORG_ID}/review`) => {
  const first = review({});
  const reviews = [
    first,
    review({ id: PIECE, medium: "design", title: "Carrossel Aurora", cover: "p1", notes: [], version: 1 }),
    review({ id: DONE, title: "Teaser antigo", status: "approved", notes: [] }),
  ];
  const api = createFakeApi(seedLegacyState()) as ApiClient;
  const calls: string[] = [];
  api.videoReviews = {
    list: async () => ({ reviews: [...reviews] }),
    get: async (_o, id) => reviews.find((r) => r.id === id) ?? first,
    videoUrl: (_o, id, v) => `/video/${id}/${v}`,
    addNote: async (_o, id, input) => {
      calls.push(`note:${id}:${input.version}:${input.atMs}:${input.body}`);
      return note({ body: input.body, atMs: input.atMs });
    },
    addVoiceNote: async () => note({}),
    deleteNote: async () => {},
    dismiss: async (_o, id, input) => {
      calls.push(`dismiss:${id}:${input.version}:${input.dismissed}`);
      const index = reviews.findIndex((r) => r.id === id);
      const review = reviews[index];
      if (!review) throw new Error("Missing review");
      reviews[index] = { ...review, dismissed: input.dismissed };
    },
    decide: async (_o, id, input) => {
      calls.push(`decide:${id}:${input.decision}:${input.version}`);
      return first;
    },
  };
  const app = await renderApp(path, { api });
  await settle(10);
  return { calls, router: app.router, main: screen().getByRole("main") };
};

const click = async (el: HTMLElement) => {
  await act(async () => fireEvent.click(el));
  await settle(6);
};
const rowAction = (main: HTMLElement, title: string, name: string) => {
  const row = within(main).getByText(title).closest("li");
  if (!row) throw new Error("Missing review row");
  return within(row).getByRole("button", { name });
};
const openVideo = async (main: HTMLElement) => {
  await click(within(main).getByRole("button", { name: /Vista Mar/ }));
  return within(screen().getByRole("dialog"));
};

test("the queue shows both covers and actions, keeping the player and pins for the selected piece", async () => {
  const restore = onScreen(".rf-cover");
  try {
    const { main } = await go();
    expect(within(main).getByRole("button", { name: "Tudo" }).getAttribute("aria-pressed")).toBe("true");
    expect(main.querySelector("video")?.getAttribute("src")).toBe(`/video/${VIDEO}/3#t=0.1`);
    expect(within(main).getAllByRole("button", { name: "Aprovar" })).toHaveLength(2);
    expect(within(main).queryByText("Studio de Vídeo")).toBeNull();
    expect(within(main).queryByText("Revisar cenas")).toBeNull();
    expect(within(main).getByText("Carrossel Aurora")).toBeTruthy();
    expect(within(main).queryByText("Teaser antigo")).toBeNull();
    expect(within(main).queryByText("Trocar a música")).toBeNull();
    const dialog = await openVideo(main);
    expect(dialog.getByRole("button", { name: "Comentário 1 em 0:11" })).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Comentário 2 em 0:31" })).toBeTruthy();
    expect(dialog.getByText("Logo maior no começo")).toBeTruthy();
    expect(dialog.getByText("Você · V2")).toBeTruthy();
    expect(dialog.getByText("Cliente · pelo portal")).toBeTruthy();
  } finally {
    restore();
  }
});

test("approval confirms the version on the selected row", async () => {
  const { main, calls } = await go();
  await click(rowAction(main, "Carrossel Aurora", "Aprovar"));
  expect(calls).toEqual([]);
  await click(within(screen().getByRole("dialog")).getByRole("button", { name: "Aprovar" }));
  expect(calls).toEqual([`decide:${PIECE}:approve:1`]);
});

test("approval inside the preview also confirms the version before delivering it", async () => {
  const { main, calls } = await go();
  const dialog = await openVideo(main);
  await click(dialog.getByRole("button", { name: "Aprovar" }));
  expect(dialog.getByText(/Aprovar esta versão/)).toBeTruthy();
  expect(calls).toEqual([]);
  await click(dialog.getByRole("button", { name: "Cancelar" }));
  expect(dialog.queryByText(/Aprovar esta versão/)).toBeNull();
  await click(dialog.getByRole("button", { name: "Aprovar" }));
  await click(dialog.getByRole("button", { name: "Aprovar" }));
  expect(calls).toEqual([`decide:${VIDEO}:approve:3`]);
});

test("the preview can save a timed note, then send all notes", async () => {
  const { main, calls } = await go();
  const dialog = await openVideo(main);
  await click(dialog.getByRole("button", { name: "Comentar no vídeo" }));
  fireEvent.change(dialog.getByPlaceholderText("O que muda aqui?"), { target: { value: "Cortar antes" } });
  await click(dialog.getByRole("button", { name: "Salvar" }));
  expect(calls).toContain(`note:${VIDEO}:3:0:Cortar antes`);
  await click(dialog.getByRole("button", { name: "Pedir ajustes · 1" }));
  expect(calls).toContain(`decide:${VIDEO}:changes:3`);
});

test("the row's change request can write and send a general note", async () => {
  const { main, calls } = await go();
  await click(rowAction(main, "Vista Mar", "Pedir ajustes"));
  const dialog = within(screen().getByRole("dialog"));
  fireEvent.change(dialog.getByPlaceholderText("O que muda aqui?"), { target: { value: "Trocar a cor" } });
  await click(dialog.getByRole("button", { name: "Pedir ajustes" }));
  expect(calls).toEqual([`note:${VIDEO}:3:null:Trocar a cor`, `decide:${VIDEO}:changes:3`]);
});

test("a dismissal is reversible from personal history and never approves or rejects the piece", async () => {
  const { main, calls } = await go();
  await click(rowAction(main, "Vista Mar", "Descartar"));
  await click(within(screen().getByRole("dialog")).getByRole("button", { name: "Descartar" }));
  expect(within(main).queryByText("Vista Mar")).toBeNull();
  await click(within(main).getByRole("button", { name: "Histórico" }));
  expect(within(main).getByText("Teaser antigo")).toBeTruthy();
  await click(within(main).getByRole("button", { name: "Restaurar" }));
  expect(calls).toEqual([`dismiss:${VIDEO}:3:true`, `dismiss:${VIDEO}:3:false`]);
});

test("art filter, the full review and the old complete library remain available", async () => {
  const { main, router } = await go();
  await click(within(main).getByRole("button", { name: /Artes/ }));
  expect(within(main).queryByText("Vista Mar")).toBeNull();
  await click(within(main).getByRole("button", { name: /Carrossel Aurora/ }));
  const dialog = within(screen().getByRole("dialog"));
  expect(dialog.getByRole("link", { name: "Ver a peça" }).getAttribute("href")).toBe(`/org/${ORG_ID}/review/${PIECE}`);
  await click(dialog.getByRole("button", { name: "Fechar" }));
  await click(within(main).getByRole("link", { name: "Lista completa" }));
  expect(router.state.location.search).toMatchObject({ view: "list" });
  const list = screen().getByRole("main");
  expect(within(list).getByRole("link", { name: /Vista Mar/ })).toBeTruthy();
  expect(within(list).getByRole("link", { name: "Voltar à Revisão" })).toBeTruthy();
});

test("a review's own address still opens the full page", async () => {
  const { main } = await go(`/org/${ORG_ID}/review/${VIDEO}`);
  expect(within(main).getByRole("heading", { name: "Vista Mar" })).toBeTruthy();
  expect(within(main).getByRole("button", { name: "Pedir mudanças" })).toBeTruthy();
});

test("the preview steps through this version alone, keeping earlier pins in the history", async () => {
  const { main } = await go();
  const dialog = await openVideo(main);
  const video = screen().getByRole("dialog").querySelector("video") as HTMLVideoElement;
  await click(dialog.getByRole("button", { name: "Próximo comentário" }));
  expect(video.currentTime).toBe(31);
  expect(dialog.getByText("Comentário 1 de 1")).toBeTruthy();
  expect(dialog.getByRole("button", { name: "Comentário anterior" }).hasAttribute("disabled")).toBe(true);
  await click(dialog.getByRole("button", { name: "Comentário 1 em 0:11" }));
  expect(video.currentTime).toBe(11);
  await click(dialog.getByRole("button", { name: "Próximo comentário" }));
  expect(video.currentTime).toBe(31);
});

test("the queue opens a comparison over the preview and returns to the same decision", async () => {
  const { main, calls } = await go();
  const preview = await openVideo(main);
  await click(preview.getByRole("button", { name: "Comparar versões" }));
  const pair = screen().getByRole("dialog", { name: "Comparar versões" });
  expect([...pair.querySelectorAll("video")].map((v) => v.getAttribute("src"))).toEqual([
    `/video/${VIDEO}/2`,
    `/video/${VIDEO}/3`,
  ]);
  await click(within(pair).getByRole("button", { name: "Fechar" }));
  expect(screen().getByRole("dialog", { name: "Vista Mar" })).toBeTruthy();
  expect(calls).toEqual([]);
});

test("12ae69b2a3 preview retains only sent previous notes and orders ties by round then input order", () => {
  forAll(array(tuple(pick([1, 2, 3, 4]), bool, pick([null, 0, 500, 700]))), (rows) => {
    const notes = rows.map(([version, sent, atMs], i) => note({ id: String(i), version, sent, atMs }));
    const shown = shownNotes(review({ notes }));
    const expected = [0, 500, 700, null].flatMap((t) =>
      [3, 2].flatMap((version) =>
        notes.filter((n) => n.atMs === t && n.version === version && (version === 3 || n.sent)),
      ),
    );
    expect(shown.length).toBe(expected.length);
    expect(shown.every((n, i) => n === expected[i])).toBe(true);
  });
});
