import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient } from "@dougbot/client";
import { placeOfPath } from "@dougbot/client/lib/places";
import type { StudioAction, StudioProject, StudioStart } from "@dougbot/ui/app-api";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedLegacyState } from "./fake-api";
import { renderApp, screen, settle, showIn } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const now = "2026-01-03T19:00:00Z";
const input: StudioStart = {
  brief: "Aurora",
  client: "",
  language: "pt",
  aspect: "16:9",
  preference: "balanced",
  count: 2,
  bible: "",
  sources: [],
  mode: "plan",
  remember: false,
};
const board = {
  title: "Aurora",
  bible: "Tons quentes",
  summary: "Um novo dia",
  scenes: [
    { label: "Abertura", prompt: "Sol", seconds: 5, camera: "Fixa", narration: "Olá" },
    { label: "Fim", prompt: "Luar", seconds: 4, camera: "Panorama", narration: "", caption: "Até logo" },
  ],
};
const project = (over: Partial<StudioProject> = {}): StudioProject => ({
  id: "p-1",
  revision: 4,
  title: board.title,
  client: "Estação",
  stage: "draft",
  createdAt: now,
  updatedAt: now,
  cadence: "off",
  input,
  board,
  sources: [],
  memory: "",
  clips: [null, null],
  spent: 0,
  outputs: [],
  ...over,
});
const output = {
  kind: "master",
  aspect: "16:9",
  version: 2,
  reviewId: "review-1",
  durationMs: 9000,
  artifactId: "movie-2",
  coverId: "cover-2",
  createdAt: now,
} as const;
const review = {
  status: "changes",
  notes: ["Usar lua cheia"],
  scenes: [
    { label: "Abertura", startMs: 0, endMs: 5000, approved: true },
    { label: "Fim", startMs: 5000, endMs: 9000, approved: false },
  ],
};
const price = { model: "Modelo", quality: "HD", seconds: 4, credits: 11 };
const main = () => within(screen().getByRole("main"));
const button = (name: string | RegExp) => main().getByRole("button", { name });
const click = async (el: HTMLElement) => {
  await act(async () => fireEvent.click(el));
  await settle(5);
};
const change = (label: string, value: string) => fireEvent.change(main().getByLabelText(label), { target: { value } });
const go = async (initial?: StudioProject, english = false, failOnce = false) => {
  const api = createFakeApi(seedLegacyState()) as ApiClient;
  let current = initial ?? project();
  const created: StudioStart[] = [];
  const actions: StudioAction[] = [];
  const uploaded: string[] = [];
  const upload = api.artifacts.upload;
  api.artifacts.upload = async (org, file, options) => {
    if (failOnce && uploaded.length === 1) {
      failOnce = false;
      throw new Error("failed");
    }
    const done = await upload(org, file, options);
    uploaded.push(done.id);
    return done;
  };
  api.studio = {
    list: async () => (initial ? [current] : []),
    get: async () => current,
    create: async (_org, start) => {
      created.push(start);
      current = project({ input: start, stage: "planning" });
      return current;
    },
    act: async (org, id, revision, action) => {
      expect([org, id, revision]).toEqual([ORG_ID, current.id, current.revision]);
      actions.push(action);
      current = { ...current, revision: revision + 1 };
      if (action.kind === "quote")
        current = {
          ...current,
          board: action.board,
          framesOnly: action.framesOnly,
          prices: current.prices ?? [null, price],
          stage: "quoted",
        };
      if (action.kind === "save") current = { ...current, board: action.board, stage: "draft" };
      if (action.kind === "stop") current = { ...current, stage: "stopped" };
      if (action.kind === "retry") current = { ...current, stage: "generating" };
      return current;
    },
  };
  const app = await renderApp(`/org/${ORG_ID}/video-studio`, { api });
  await settle(10);
  if (english) await showIn(app.services, "en");
  expect(main().getByText("Sonetol Plus")).toBeTruthy();
  if (initial) {
    await click(button(english ? "Resume production" : "Continuar produção"));
    await click(button(/Aurora/));
  }
  return {
    created,
    actions,
    uploaded,
    refresh: async (next: StudioProject) => {
      current = next;
      await act(async () => {
        await app.services.queryClient.invalidateQueries({ queryKey: ["org", ORG_ID, "video-studio"] });
      });
      await settle(5);
    },
  };
};

test("Studio opens independently of Review where a single brief is enough", async () => {
  const { created } = await go();
  expect(button("Criar do zero").getAttribute("aria-pressed")).toBe("true");
  expect(button("Editar meu material")).toBeTruthy();
  await click(button("Continuar produção"));
  await click(button("Novo vídeo"));
  change("Que vídeo você quer criar?", "  Aurora  ");
  await click(button("Criar roteiro"));
  expect(created).toEqual([{ ...input, count: 4 }]);
  expect(button("Cancelar produção")).toBeTruthy();
});

test("footage follows upload order and can be cut locally without a prompt or a voice", async () => {
  const { created, uploaded } = await go();
  await click(button("Editar meu material"));
  const file = main()
    .getByRole("button", { name: /Arraste ou escolha/ })
    .querySelector("input");
  if (!file) throw new Error("Missing file control");
  const files = Array.from({ length: 21 }, (_, i) => new File(["film"], `take-${21 - i}.mp4`, { type: "video/mp4" }));
  fireEvent.change(file, { target: { files } });
  expect(main().getByText("Escolha até 20 vídeos.")).toBeTruthy();
  fireEvent.change(file, { target: { files: files.slice(0, 2) } });
  await click(main().getByRole("radio", { name: /Remover pausas/ }));
  await click(button("Montar sem IA"));
  expect(uploaded).toHaveLength(2);
  expect(created[0]).toMatchObject({ mode: "local", sources: uploaded });
  expect(created[0]?.voice).toBeUndefined();
});

test("a revised prompt invalidates the quote and preserves the approved scene by index", async () => {
  const { actions } = await go(
    project({ outputs: [output], review, stage: "quoted", prices: [null, price], clips: ["first", "second"] }),
  );
  expect(main().getByText("Usar lua cheia")).toBeTruthy();
  expect(main().getByRole("link", { name: "Revisar cenas" }).getAttribute("href")).toBe(
    `/org/${ORG_ID}/video-studio/review/review-1?project=p-1`,
  );
  expect(main().getByRole("link", { name: "Abrir na Revisão" }).getAttribute("href")).toBe(
    `/org/${ORG_ID}/review/review-1`,
  );
  expect(main().getByLabelText("Imagem e ação").closest("fieldset")?.disabled).toBe(true);
  expect(main().queryByRole("button", { name: "Mover cena para depois" })).toBeNull();
  expect(button("Produzir nova versão")).toBeTruthy();
  await click(button(/Cena 2 · Fim/));
  change("Imagem e ação", "Lua cheia");
  expect(main().queryByRole("button", { name: "Produzir nova versão" })).toBeNull();
  await click(button("Calcular créditos"));
  expect(actions).toEqual([
    {
      kind: "quote",
      board: { ...board, scenes: board.scenes.map((item, i) => (i === 1 ? { ...item, prompt: "Lua cheia" } : item)) },
    },
  ]);
  await click(button("Produzir nova versão"));
  expect(actions).toHaveLength(1);
  await click(within(screen().getByRole("dialog")).getByRole("button", { name: "Confirmar · 11 créditos" }));
  expect(actions.at(-1)).toEqual({ kind: "produce", credits: 11 });
});

test("an approved master stays read only, including the character guide", async () => {
  await go(project({ outputs: [output], review: { ...review, status: "approved" }, stage: "ready" }));
  await click(button(/Cena 2 · Fim/));
  expect(main().getByLabelText("Narração").closest("fieldset")?.disabled).toBe(true);
  expect(main().getByLabelText("Guia de personagens e estilo").closest("fieldset")?.disabled).toBe(true);
  expect(main().queryByRole("button", { name: "Calcular créditos" })).toBeNull();
});

test("English review requires confirmation even when every shot is reused", async () => {
  const { actions } = await go(project({ stage: "quoted", prices: [null, null], clips: ["first", "second"] }), true);
  await click(button("Produce video"));
  const dialog = within(screen().getByRole("dialog"));
  expect(actions).toEqual([]);
  await click(dialog.getByRole("button", { name: "Confirm · 0 credits" }));
  expect(actions).toEqual([{ kind: "produce", credits: 0 }]);
});

test("production progress counts real clips and cancellation can be resumed", async () => {
  const { actions } = await go(project({ stage: "generating", clips: ["first", null] }));
  expect(main().getByRole("progressbar").getAttribute("value")).toBe("1");
  await click(button("Cancelar produção"));
  await click(button("Tentar novamente"));
  expect(actions).toEqual([{ kind: "stop" }, { kind: "retry" }]);
});

test("advanced creation validates scene count and sends the client's opt-in, voice and reference", async () => {
  const { created, uploaded } = await go();
  change("Que vídeo você quer criar?", "Café");
  await click(button("Opções avançadas"));
  change("Cenas", "41");
  expect(button("Criar roteiro").hasAttribute("disabled")).toBe(true);
  change("Cenas", "40");
  change("Cliente", " Aurora ");
  await click(main().getByRole("checkbox", { name: /Lembrar preferências/ }));
  change("ID da voz ElevenLabs (opcional)", "voice_1");
  change("Guia de personagens e estilo", "Chapéu azul");
  const file = button(/Adicionar imagem de referência/).querySelector("input");
  if (!file) throw new Error("Missing file control");
  fireEvent.change(file, { target: { files: [new File(["photo"], "foto.jpg", { type: "image/jpeg" })] } });
  await click(button("Criar roteiro"));
  expect(uploaded).toHaveLength(1);
  expect(created[0]).toMatchObject({
    client: "Aurora",
    count: 40,
    bible: "Chapéu azul",
    remember: true,
    referenceId: uploaded[0],
    voice: "voice_1",
    sources: [],
  });
});

test("after a partial upload failure the next attempt keeps the first file and sends the AI cut directly", async () => {
  const { created, uploaded } = await go(undefined, false, true);
  await click(button("Editar meu material"));
  const file = button(/Arraste ou escolha/).querySelector("input");
  if (!file) throw new Error("Missing file control");
  fireEvent.change(file, {
    target: { files: ["a", "b"].map((name) => new File(["clip"], `${name}.mp4`, { type: "video/mp4" })) },
  });
  await click(button("Editar com IA"));
  expect(uploaded).toHaveLength(1);
  expect(created).toHaveLength(0);
  await click(button("Editar com IA"));
  expect(uploaded).toHaveLength(2);
  expect(created[0]).toMatchObject({ sources: uploaded, count: 2, mode: "auto" });
});

test("manual cuts validate time ranges, then save at millisecond precision without changing adjacent shots", async () => {
  const footage = board.scenes.map((s, sourceIndex) => ({ ...s, sourceIndex, startMs: 0, endMs: s.seconds * 1000 }));
  const { actions } = await go(
    project({
      board: { ...board, scenes: footage },
      input: { ...input, sources: ["one", "two"] },
      sources: [
        { name: "um.mp4", durationMs: 5000 },
        { name: "dois.mp4", durationMs: 4000 },
      ],
    }),
  );
  change("Saída (s)", "5.001");
  expect(button("Salvar").hasAttribute("disabled")).toBe(true);
  change("Saída (s)", "4.25");
  change("Entrada (s)", "1.125");
  await click(button("Salvar"));
  expect(actions).toEqual([
    {
      kind: "save",
      board: {
        ...board,
        scenes: footage.map((s, index) => (index ? s : { ...s, startMs: 1125, endMs: 4250, seconds: 3.125 })),
      },
    },
  ]);
});

test("an approval made in Review while editing blocks a stale draft even at the same revision", async () => {
  const current = project({ stage: "ready", outputs: [output], review });
  const { refresh } = await go(current);
  await click(button(/Cena 2 · Fim/));
  change("Câmera", "Lateral");
  await refresh({ ...current, review: { ...review, scenes: review.scenes.map((s) => ({ ...s, approved: true })) } });
  expect(main().getByRole("alert").textContent).toContain("aprovações mudaram");
  expect(main().queryByRole("button", { name: "Salvar" })).toBeNull();
  await click(button("Descartar alterações"));
  expect((main().getByLabelText("Câmera") as HTMLInputElement).value).toBe("Panorama");
});

test("failed AI edits offer a local cut using the original uploaded files", async () => {
  const { actions } = await go(
    project({
      stage: "failed",
      input: { ...input, mode: "auto", sources: ["clip"] },
      error: "Check the AI settings and source files.",
    }),
  );
  expect(main().getByText(/arquivos de origem/)).toBeTruthy();
  expect(main().getByText("Vídeo de origem indisponível")).toBeTruthy();
  expect(main().queryByRole("combobox", { name: "Vídeo de origem" })).toBeNull();
  await click(button("Montar sem IA"));
  expect(actions).toEqual([{ kind: "local" }]);
});

test("changes on several shots survive navigation and confirmation uses their full quoted sum", async () => {
  const { actions } = await go(project({ stage: "quoted", prices: [{ ...price, credits: 7 }, price] }));
  change("Câmera", "Travelling");
  await click(button("Próxima cena"));
  change("Legenda", "Amanhã");
  await click(button("Cena anterior"));
  expect((main().getByLabelText("Câmera") as HTMLInputElement).value).toBe("Travelling");
  await click(button("Calcular créditos"));
  expect(actions[0]).toMatchObject({
    kind: "quote",
    board: { scenes: [{ camera: "Travelling" }, { caption: "Amanhã" }] },
  });
  await click(button("Produzir vídeo"));
  await click(within(screen().getByRole("dialog")).getByRole("button", { name: "Confirmar · 18 créditos" }));
  expect(actions[1]).toEqual({ kind: "produce", credits: 18 });
});

test("the image budget never confirms a movie, and the still can be inspected before ordering motion", async () => {
  const { actions, refresh } = await go(project());
  await click(button("Orçar prévias em imagens"));
  expect(actions[0]).toMatchObject({ kind: "quote", framesOnly: true });
  await click(button("Gerar imagens"));
  const dialog = within(screen().getByRole("dialog"));
  expect(dialog.getByText(/Só as imagens/)).toBeTruthy();
  await click(dialog.getByRole("button", { name: /Confirmar/ }));
  expect(actions[1]).toEqual({ kind: "produce", credits: 11, framesOnly: true });
  await refresh(project({ revision: 7, frames: ["still1", "still2"] }));
  expect(main().getByText("Prévia da cena")).toBeTruthy();
  expect(main().queryByRole("button", { name: "Gerar imagens" })).toBeNull();
  await click(button("Calcular créditos"));
  expect(actions[2]).toEqual({ kind: "quote", board });
});

test("Tools opens Studio independently and keeps the classic handoff separate from the scene player", async () => {
  const api = createFakeApi(seedLegacyState()) as ApiClient;
  await renderApp(`/org/${ORG_ID}/tools`, { api });
  await settle(10);
  const tile = main().getByRole("link", { name: /Studio de Vídeo/ });
  expect(tile.getAttribute("href")).toBe(`/org/${ORG_ID}/video-studio`);
  expect(tile.textContent).toContain("Sonetol Plus");
  expect(placeOfPath(`/org/${ORG_ID}/video-studio/review/test`)).toBe("tools");
  expect(placeOfPath(`/org/${ORG_ID}/review/test`)).toBe("review");
});
