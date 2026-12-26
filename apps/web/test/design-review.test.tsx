import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReview } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/* Design review (docs/adr/doug-0010-design-review.md): the slides, numbered pins and notes by slide, the editor's lock. */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const REVIEW_ID = "11111111-2222-4333-8444-555555555555";
const note = (n: Partial<VideoReview["notes"][number]>): VideoReview["notes"][number] => ({
  id: crypto.randomUUID(),
  version: 1,
  atMs: null,
  endMs: null,
  page: null,
  kind: null,
  x: null,
  y: null,
  body: "",
  attachments: [],
  voice: false,
  author: { id: "u1", name: "Ana" },
  sent: false,
  createdAt: new Date().toISOString(),
  ...n,
});
const review = (over: Partial<VideoReview> = {}): VideoReview => ({
  id: REVIEW_ID,
  medium: "design",
  title: "Carrossel Aurora",
  client: "Café Aurora",
  status: "in_review",
  version: 1,
  artifactId: "a1",
  cover: "a1",
  agent: { id: "agent-1", name: "Rosa", handle: "rosa" },
  channelId: ENG_ID,
  threadId: null,
  openNotes: 2,
  updatedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  brief: "Carrossel de venda, 3 lâminas.",
  links: [],
  versions: [
    {
      version: 1,
      artifactId: "a1",
      note: "",
      light: false,
      pages: ["a1", "a2", "a3"],
      source: true,
      editedBy: null,
      createdAt: "",
    },
  ],
  notes: [
    note({ page: 2, x: 0.8, y: 0.2, kind: "layout", body: "foto em tela cheia" }),
    note({ page: 1, x: 0.5, y: 0.5, body: "logo no fundo" }),
    note({ page: null, body: "tom mais quente" }),
  ],
  decidedBy: null,
  decidedAt: null,
  ...over,
});

const go = async (r: VideoReview) => {
  const api = createFakeApi(seedState()) as ApiClient;
  const calls: string[] = [];
  api.videoReviews = {
    list: async () => ({ reviews: [r] }),
    get: async () => r,
    videoUrl: () => "",
    pageUrl: (_o, _r, v, n) => `/pages/${v}/${n}`,
    pagesZipUrl: (_o, _r, v, opts) => `/pages/${v}/pages.zip?name=${encodeURIComponent(opts?.name ?? "")}`,
    source: async () => "<html><body><section class='slide'><h1>Oi</h1></section></body></html>",
    saveDesign: async () => r,
    addNote: async (_o, _r, input) => {
      calls.push(`note:${input.page}:${input.body}`);
      return note({
        body: input.body,
        page: input.page ?? null,
        x: input.x ?? null,
        y: input.y ?? null,
        kind: input.kind ?? null,
      });
    },
    addVoiceNote: async () => note({}),
    deleteNote: async () => {},
    decide: async (_o, _r, input) => {
      calls.push(`decide:${input.decision}`);
      return r;
    },
  };
  await renderApp(`/org/${ORG_ID}/review/${REVIEW_ID}`, { api });
  await settle(10);
  return calls;
};

test("a piece shows its slides, the pins of the slide in view and its notes numbered in slide order", async () => {
  await go(review());
  const main = screen().getByRole("main");
  expect(within(main).getByText("Lâmina 1 de 3")).toBeTruthy();
  expect((within(main).getByRole("img", { name: "Lâmina 1" }) as HTMLImageElement).getAttribute("src")).toBe(
    "/pages/1/1",
  );
  // Pins are numbered as the list is, slide by slide: the slide-1 note is 1 even though it was written second.
  const pins = [...main.querySelectorAll(".dr-hit .dr-pin")].map((p) => p.textContent);
  expect(pins).toEqual(["1"]);
  expect(main.querySelectorAll(".dr-strip .dr-thumb").length).toBe(3);
  await act(async () => fireEvent.click(within(main).getByRole("button", { name: "Próxima lâmina" })));
  await settle(3);
  expect([...main.querySelectorAll(".dr-hit .dr-pin")].map((p) => p.textContent)).toEqual(["2"]);
  expect(within(main).getByText("Peça toda")).toBeTruthy();
});

test("the slide and its pins keep the picture's proportions when fit gives way to zoom", async () => {
  await go(review());
  const main = screen().getByRole("main");
  const board = main.querySelector(".dr-board") as HTMLElement;
  const picture = main.querySelector(".dr-picture") as HTMLImageElement;
  Object.defineProperties(picture, { naturalWidth: { value: 1440 }, naturalHeight: { value: 900 } });
  await act(async () => fireEvent.load(picture));
  const fit = Number.parseFloat(board.style.width);
  expect(board.style.aspectRatio).toBe("1440 / 900");
  expect(board.style.height).toBe("");
  expect(main.querySelector(".dr-canvas[data-zoomed]")).toBeNull();
  await act(async () => fireEvent.click(within(main).getByRole("radio", { name: "200%" })));
  expect(board.closest(".dr-canvas[data-zoomed]")).toBeTruthy();
  expect(Number.parseFloat(board.style.width)).toBeCloseTo(fit * 2);
  expect(board.style.aspectRatio).toBe("1440 / 900");
  expect(board.querySelector(".dr-hit .dr-pin")?.textContent).toBe("1");
});

test("a tap on the slide opens a note there; saving sends its slide", async () => {
  const calls = await go(review({ notes: [] }));
  const main = screen().getByRole("main");
  const hit = main.querySelector(".dr-hit") as HTMLElement;
  await act(async () => {
    fireEvent.pointerDown(hit, { clientX: 10, clientY: 10 });
    fireEvent.pointerUp(hit, { clientX: 10, clientY: 10 });
  });
  await settle(3);
  fireEvent.change(within(main).getByPlaceholderText("O que muda aqui?"), { target: { value: "título maior" } });
  await act(async () => fireEvent.click(within(main).getByRole("button", { name: "Salvar" })));
  await settle(4);
  expect(calls).toContain("note:1:título maior");
});

test("Editar stays locked on pictures only and while the agent works on changes", async () => {
  await go(
    review({
      versions: [
        {
          version: 1,
          artifactId: "a1",
          note: "",
          light: false,
          pages: ["a1"],
          source: false,
          editedBy: null,
          createdAt: "",
        },
      ],
    }),
  );
  expect(screen().getByText("Esta versão é só imagem: não há o que editar.")).toBeTruthy();
  cleanup();
  await go(review({ status: "changes" }));
  expect(screen().getByText(/^Só a versão mais nova pode ser editada/)).toBeTruthy();
  expect((screen().getByRole("radio", { name: "Editar" }) as HTMLButtonElement).disabled).toBe(true);
});

test("an approved piece opens in the editor", async () => {
  await go(review({ status: "approved" }));
  const edit = screen().getByRole("radio", { name: "Editar" }) as HTMLButtonElement;
  expect(edit.disabled).toBe(false);
  await act(async () => fireEvent.click(edit));
  await settle(3);
  expect(edit.getAttribute("aria-checked")).toBe("true");
});

test("carousel with multiple slides offers a .zip download link, single slide does not", async () => {
  await go(review());
  const zipLink = screen().getByRole("link", { name: "Baixar todas (.zip)" }) as HTMLAnchorElement;
  expect(zipLink.getAttribute("href")).toContain("/pages.zip");
  cleanup();
  await go(
    review({
      versions: [
        {
          version: 1,
          artifactId: "a1",
          note: "",
          light: false,
          pages: ["a1"],
          source: true,
          editedBy: null,
          createdAt: "",
        },
      ],
    }),
  );
  expect(screen().queryByRole("link", { name: "Baixar todas (.zip)" })).toBeNull();
});

test("leaving a typed draft by switching slides saves the comment automatically", async () => {
  const calls = await go(review({ notes: [] }));
  const main = screen().getByRole("main");
  const hit = main.querySelector(".dr-hit") as HTMLElement;
  await act(async () => {
    fireEvent.pointerDown(hit, { clientX: 10, clientY: 10 });
    fireEvent.pointerUp(hit, { clientX: 10, clientY: 10 });
  });
  await settle(3);
  fireEvent.change(within(main).getByPlaceholderText("O que muda aqui?"), { target: { value: "ajuste na capa" } });
  await act(async () => fireEvent.click(within(main).getByRole("button", { name: "Próxima lâmina" })));
  await settle(4);
  expect(calls).toContain("note:1:ajuste na capa");
});

test("cancelling a typed draft asks in a dialog before discarding", async () => {
  const calls = await go(review({ notes: [] }));
  const main = screen().getByRole("main");
  const hit = main.querySelector(".dr-hit") as HTMLElement;
  await act(async () => {
    fireEvent.pointerDown(hit, { clientX: 10, clientY: 10 });
    fireEvent.pointerUp(hit, { clientX: 10, clientY: 10 });
  });
  await settle(3);
  fireEvent.change(within(main).getByPlaceholderText("O que muda aqui?"), {
    target: { value: "rascunho importante" },
  });
  await act(async () => fireEvent.click(within(main).getByRole("button", { name: "Cancelar" })));
  const dialog = screen().getByRole("dialog", { name: "Descartar este comentário?" });
  expect(dialog.textContent).toContain("Ele ainda não foi salvo.");
  // Backing out keeps the draft open.
  await act(async () => fireEvent.click(within(dialog).getByText("Cancelar")));
  expect((within(main).getByPlaceholderText("O que muda aqui?") as HTMLTextAreaElement).value).toBe(
    "rascunho importante",
  );
  // Confirming discards it without saving.
  await act(async () => fireEvent.click(within(main).getByRole("button", { name: "Cancelar" })));
  await act(async () =>
    fireEvent.click(
      within(screen().getByRole("dialog", { name: "Descartar este comentário?" })).getByRole("button", {
        name: "Descartar",
      }),
    ),
  );
  await settle(2);
  expect(within(main).queryByPlaceholderText("O que muda aqui?")).toBeNull();
  expect(calls).toEqual([]);
});

test("approving with unsent comments asks for confirmation first", async () => {
  const calls = await go(review({ notes: [note({ page: 1, x: 0.5, y: 0.5, body: "trocar logo", sent: false })] }));
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "Aprovar" })));
  expect(calls).toEqual([]);
  const dialog = screen().getByRole("dialog", { name: "Aprovar com comentários pendentes?" });
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Aprovar mesmo assim" })));
  await settle(4);
  expect(calls).toEqual(["decide:approve"]);
});

test("a requested pin reveals the same slide in both versions, including removed and missing slides", async () => {
  const first = review().versions[0];
  if (!first) throw new Error("Missing slide");
  const calls = await go(
    review({
      version: 2,
      versions: [first, { ...first, version: 2, pages: ["b1", "b2", "b3", "b4"], missingPages: [3] }],
      notes: [
        note({ page: 2, x: 0.32, y: 0.88, body: "Ampliar o preço", sent: true }),
        note({ page: 1, body: "Ainda não enviado" }),
      ],
    }),
  );
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "Comparar versões" })));
  await settle(2);
  const el = screen().getByRole("dialog", { name: "Comparar versões" });
  const d = within(el);
  const urls = () => [...el.querySelectorAll(".vr-compare__frame img")].map((img) => img.getAttribute("src"));
  expect(urls()).toEqual(["/pages/1/1", "/pages/2/1"]);
  expect(d.queryByText("Ainda não enviado")).toBeNull();
  await act(async () => fireEvent.click(d.getByRole("button", { name: /Ampliar o preço/ })));
  expect(urls()).toEqual(["/pages/1/2", "/pages/2/2"]);
  await act(async () => fireEvent.click(d.getByRole("radio", { name: "Sobrepor" })));
  await act(async () => fireEvent.change(d.getByRole("slider"), { target: { value: "30" } }));
  expect(el.querySelector<HTMLElement>(".vr-compare__line")?.style.left).toBe("30%");
  await act(async () => fireEvent.click(d.getByRole("button", { name: "Próxima lâmina" })));
  expect(urls()).toEqual(["/pages/1/3"]);
  expect(d.getByText("Arquivo indisponível")).toBeTruthy();
  await act(async () => fireEvent.click(d.getByRole("button", { name: "Próxima lâmina" })));
  expect(urls()).toEqual(["/pages/2/4"]);
  expect(d.getByText("Esta versão não tem essa lâmina")).toBeTruthy();
  expect(calls).toEqual([]);
});

test("an edit without exported pictures keeps the sandbox and cannot send the old picture as new evidence", async () => {
  const first = review().versions[0];
  if (!first) throw new Error("Missing slide");
  const calls = await go(
    review({
      version: 2,
      versions: [first, { ...first, version: 2, pages: [], editedBy: { id: "u2", name: "Bia" } }],
      notes: [note({ page: 1, body: "Mudar a fonte", sent: true })],
    }),
  );
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "Comparar versões" })));
  await settle(5);
  const el = screen().getByRole("dialog", { name: "Comparar versões" });
  expect(el.querySelectorAll(".vr-compare__frame img")).toHaveLength(1);
  const frame = el.querySelector("iframe");
  expect(frame?.getAttribute("sandbox")).toContain("allow-scripts");
  expect(frame?.getAttribute("sandbox")).not.toContain("allow-same-origin");
  expect(within(el).getByRole("button", { name: "Conferir com IA" }).hasAttribute("disabled")).toBe(true);
  expect(calls).toEqual([]);
});
