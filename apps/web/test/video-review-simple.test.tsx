import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReview } from "@dougbot/client";
import { box, place } from "@dougbot/ui/testing";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { samplePlaces } from "../src/components/video-review/comparison";
import { createFakeApi, ENG_ID, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * The video review's simple view (docs/adr/doug-0012-editor-delivery.md, addendum 2026-11-27): Aprovar and Pedir
 * mudanças, one box for what changes, the editor's tools behind Ferramentas or Modo Dev.
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const REVIEW_ID = "21111111-2222-4333-8444-555555555555";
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
const version = (n: number): VideoReview["versions"][number] => ({
  version: n,
  artifactId: `v${n}`,
  note: "",
  light: true,
  pages: [],
  source: false,
  editedBy: null,
  createdAt: "",
});
const review = (over: Partial<VideoReview> = {}): VideoReview => ({
  id: REVIEW_ID,
  medium: "video",
  title: "Reels Café Aurora",
  client: "Café Aurora",
  status: "in_review",
  version: 1,
  artifactId: "v1",
  cover: null,
  agent: { id: "agent-1", name: "Rosa", handle: "rosa" },
  channelId: ENG_ID,
  threadId: null,
  openNotes: 0,
  updatedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  brief: "Reels de 30 s.",
  links: [],
  versions: [version(1)],
  notes: [],
  decidedBy: null,
  decidedAt: null,
  ...over,
});

const go = async (r: VideoReview, advanced = false, studio = false, get = () => structuredClone(r)) => {
  const api = createFakeApi(withChatPrefs(seedState(), advanced ? { advanced: true } : {})) as ApiClient;
  const calls: string[] = [];
  api.videoReviews = {
    list: async () => ({ reviews: [r] }),
    get: async () => get(),
    updateScenes: async (_o, _r, input) => {
      const row = r.versions.find((v) => v.version === input.version);
      if (!row) throw new Error("Missing version");
      row.scenes = input.scenes;
      calls.push(`scenes:${input.version}:${input.scenes.length}:${input.scenes.filter((s) => s.approved).length}`);
      return { scenes: input.scenes };
    },
    videoUrl: (_org, id, n) => `/reviews/${id}/v${n}`,
    pageUrl: () => "",
    source: async () => "",
    saveDesign: async () => r,
    addNote: async (_o, _r, input) => {
      calls.push(`note:${input.atMs}:${input.body}`);
      return note({ body: input.body, atMs: input.atMs ?? null });
    },
    addVoiceNote: async () => note({ voice: true }),
    deleteNote: async () => {},
    decide: async (_o, _r, input) => {
      calls.push(`decide:${input.decision}${input.message ? `:${input.message}` : ""}`);
      return r;
    },
  };
  await renderApp(`/org/${ORG_ID}/${studio ? "video-studio/" : ""}review/${REVIEW_ID}`, { api });
  await settle(10);
  return { api, calls, main: screen().getByRole("main") };
};

test("at rest the client sees two actions and the hint, with no editor's tools", async () => {
  const { main } = await go(review());
  const m = within(main);
  expect(m.getByRole("button", { name: "Aprovar" })).toBeTruthy();
  expect(m.getByRole("button", { name: "Pedir mudanças" })).toBeTruthy();
  expect(m.getByText("Toque no vídeo onde quer uma mudança")).toBeTruthy();
  // Frames, speed, HD and the keys' line wait behind Ferramentas.
  expect(m.queryByRole("button", { name: "Voltar um quadro" })).toBeNull();
  expect(m.queryByRole("radiogroup", { name: "Velocidade" })).toBeNull();
  expect(m.queryByRole("button", { name: "HD" })).toBeNull();
  expect(main.querySelector(".vr-keys")).toBeNull();
  // No old cards: one place for what changes.
  expect(m.queryByText("Sobre o vídeo todo")).toBeNull();
  expect(m.queryByRole("button", { name: "Falar o que muda" })).toBeNull();

  await act(async () => fireEvent.click(m.getByRole("button", { name: "Ferramentas" })));
  await settle(2);
  expect(m.getByRole("button", { name: "Voltar um quadro" })).toBeTruthy();
  expect(m.getByRole("button", { name: "HD" })).toBeTruthy();
  expect(main.querySelector(".vr-keys")).toBeTruthy();
});

test("Modo Dev shows the tools without the toggle", async () => {
  const { main } = await go(review(), true);
  const m = within(main);
  expect(m.getByRole("button", { name: "Voltar um quadro" })).toBeTruthy();
  expect(m.queryByRole("button", { name: "Ferramentas" })).toBeNull();
});

test("Pedir mudanças opens one box; sending keeps what it says and asks for the changes", async () => {
  const { main, calls } = await go(review());
  const m = within(main);
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Pedir mudanças" })));
  await settle(2);
  const box = within(m.getByRole("region", { name: "O que muda?" }));
  expect(box.getByText("No vídeo todo")).toBeTruthy();
  expect(box.getByRole("button", { name: "Falar" })).toBeTruthy();
  expect(box.getByRole("button", { name: "Foto ou vídeo" })).toBeTruthy();
  // While the box is open the two actions step aside.
  expect(m.queryByRole("button", { name: "Aprovar" })).toBeNull();
  fireEvent.change(box.getByRole("textbox", { name: "O que muda?" }), { target: { value: "música mais calma" } });
  await act(async () => fireEvent.click(box.getByRole("button", { name: "Enviar mudanças" })));
  await settle(4);
  expect(calls).toEqual(["note:null:música mais calma", "decide:changes"]);
});

test("a tap on the picture opens the box at that second, the microphone ready but off; Esc closes it", async () => {
  const { main } = await go(review());
  const m = within(main);
  const picture = main.querySelector(".vr-picture") as HTMLElement;
  const video = main.querySelector("video") as HTMLVideoElement;
  Object.defineProperty(video, "currentTime", { configurable: true, value: 12.4, writable: true });
  await act(async () => fireEvent.click(picture, { clientX: 5, clientY: 5 }));
  await settle(2);
  const region = m.getByRole("region", { name: "O que muda?" });
  expect(within(region).getByText("Em 0:12.4")).toBeTruthy();
  // One tap starts it: nothing records before.
  expect(within(region).getByRole("button", { name: "Falar" })).toBeTruthy();
  expect(main.querySelector(".vr-rec")).toBeNull();
  expect(m.queryByText("Toque no vídeo onde quer uma mudança")).toBeNull();
  await act(async () =>
    fireEvent.keyDown(within(region).getByRole("textbox", { name: "O que muda?" }), { key: "Escape" }),
  );
  await settle(2);
  expect(m.queryByRole("region", { name: "O que muda?" })).toBeNull();
  expect(m.getByRole("button", { name: "Pedir mudanças" })).toBeTruthy();
});

// A square frame in a wide player. Its visible edges on the page are (200, 50) and (400, 250).
async function squareFrame(r = review(), get?: () => VideoReview) {
  const { main, api } = await go(r, false, true, get);
  const picture = main.querySelector(".vr-picture") as HTMLElement;
  const video = picture.querySelector("video") as HTMLVideoElement;
  place(picture, box(100, 50, 400, 200));
  place(video, box(100, 50, 400, 200));
  Object.defineProperties(video, {
    videoWidth: { value: 1000 },
    videoHeight: { value: 1000 },
    duration: { value: 60 },
  });
  await act(async () => fireEvent.loadedMetadata(video));
  return { picture, video, api, m: within(main) };
}

const mouse = (clientX: number, clientY: number) => ({
  pointerType: "mouse",
  pointerId: 1,
  button: 0,
  clientX,
  clientY,
});

test("a reverse drag clips at the frame, survives the trailing click and moves an existing note without losing text", async () => {
  const { picture, m, api } = await squareFrame();
  await act(async () => fireEvent.click(picture, mouse(250, 100)));
  expect(picture.querySelector<HTMLElement>(".vr-ring")?.style.left).toBe("37.5%");
  const field = m.getByRole("textbox", { name: "O que muda?" });
  fireEvent.change(field, { target: { value: "Mova este título" } });
  await act(async () => fireEvent.pointerDown(picture, mouse(350, 200)));
  await act(async () => fireEvent.pointerMove(picture, mouse(125, 100)));
  const area = picture.querySelector<HTMLElement>(".vr-area[data-draft]");
  expect(area?.style.left).toBe("43.75%");
  expect(area?.style.top).toBe("50%");
  expect(area?.style.width).toBe("37.5%");
  expect(area?.style.height).toBe("50%");
  await act(async () => fireEvent.pointerUp(picture, mouse(125, 100)));
  await act(async () => fireEvent.click(picture, mouse(125, 100)));
  expect(picture.querySelector(".vr-area")).toBe(area);
  const saved: unknown[] = [];
  if (!api.videoReviews) throw new Error("Missing reviews client");
  api.videoReviews.addNote = async (_org, _review, input) => {
    saved.push(input);
    return note({ body: input.body });
  };
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Salvar e continuar" })));
  expect(saved).toMatchObject([
    { atMs: 0, body: "Mova este título", x: 0.375, y: 0.5, areaWidth: 0.75, areaHeight: 0.5 },
  ]);
});

test("Escape, pointer cancellation and window blur restore the draft and consume the release click", async () => {
  const { picture, m } = await squareFrame();
  fireEvent.click(picture, mouse(250, 100));
  const field = m.getByRole("textbox", { name: "O que muda?" }) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "Não perca esta nota" } });
  for (const cancel of [
    () => fireEvent.keyDown(field, { key: "Escape" }),
    () => fireEvent.pointerCancel(picture, mouse(390, 240)),
    () => fireEvent.blur(window),
  ]) {
    fireEvent.pointerDown(picture, mouse(240, 100));
    fireEvent.pointerMove(picture, mouse(390, 240));
    expect(picture.querySelector(".vr-area")).toBeTruthy();
    await act(async () => cancel());
    fireEvent.pointerUp(picture, mouse(390, 240));
    fireEvent.click(picture, mouse(390, 240));
    expect(picture.querySelector<HTMLElement>(".vr-ring")?.style.left).toBe("37.5%");
    expect(field.isConnected && field.value).toBe("Não perca esta nota");
  }
});

test("touch scrolling never starts a selection, a tap pins and a small mouse move stays a click", async () => {
  const { picture, m } = await squareFrame();
  const touch = { ...mouse(230, 100), pointerType: "touch" };
  expect(fireEvent.pointerDown(picture, touch)).toBe(true);
  fireEvent.pointerMove(picture, { ...touch, clientX: 310, clientY: 210 });
  fireEvent.pointerCancel(picture, touch);
  expect(picture.querySelector(".vr-area")).toBeNull();
  expect(m.queryByRole("textbox")).toBeNull();
  fireEvent.click(picture, touch);
  expect(picture.querySelector(".vr-ring")).toBeTruthy();
  fireEvent.pointerDown(picture, mouse(300, 150));
  fireEvent.pointerUp(picture, mouse(303, 154));
  fireEvent.click(picture, mouse(303, 154));
  expect(picture.querySelector<HTMLElement>(".vr-ring")?.style.left).toBe("50.75%");
  fireEvent.click(picture, mouse(120, 110));
  expect(picture.querySelector(".vr-ring")).toBeNull();
});

test("keyboard users can move and size an area before opening the note", async () => {
  const { picture, m } = await squareFrame();
  expect(m.getByRole("button", { name: "Nota aqui" })).toBe(picture);
  picture.focus();
  fireEvent.keyDown(picture, { key: "ArrowLeft" });
  fireEvent.keyDown(picture, { key: "ArrowRight", shiftKey: true });
  expect(picture.querySelector<HTMLElement>(".vr-area")?.style.left).toBe("47.5%");
  expect(picture.getAttribute("aria-label")).toContain(
    "Centro a 45% da esquerda e 50% do topo. Largura 15%, altura 10%",
  );
  fireEvent.keyDown(picture, { key: "Escape" });
  expect(picture.querySelector(".vr-area")).toBeNull();
  fireEvent.keyDown(picture, { key: "ArrowDown", shiftKey: true });
  fireEvent.keyDown(picture, { key: "Enter" });
  expect(picture.querySelector(".vr-area")).toBeTruthy();
  expect(document.activeElement).toBe(m.getByRole("textbox", { name: "O que muda?" }));
});

test("a saved rectangle reappears within its time range and a pin remains a pin", async () => {
  const { picture, video } = await squareFrame(
    review({
      notes: [
        note({ atMs: 0, x: 0.5, y: 0.5, body: "Ponto" }),
        note({ atMs: 1200, endMs: 2000, x: 0.5, y: 0.5, areaWidth: 1, areaHeight: 1, body: "Área" }),
      ],
    }),
  );
  expect(picture.querySelector(".vr-ring")).toBeTruthy();
  expect(picture.querySelector(".vr-area")).toBeNull();
  video.currentTime = 1.8;
  await act(async () => fireEvent.seeked(video));
  expect(picture.querySelector(".vr-ring")).toBeNull();
  expect(picture.querySelector<HTMLElement>(".vr-area")?.style.width).toBe("50%");
  video.currentTime = 2.1;
  await act(async () => fireEvent.seeked(video));
  expect(picture.querySelector(".vr-area")).toBeNull();
});

test("notes already made stay listed, and sending with an empty box sends them", async () => {
  const { main, calls } = await go(review({ notes: [note({ atMs: 3000, body: "logo maior" })] }));
  const m = within(main);
  expect(m.getByText("logo maior")).toBeTruthy();
  expect(m.queryByText("Toque no vídeo onde quer uma mudança")).toBeNull();
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Pedir mudanças" })));
  await settle(2);
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Enviar mudanças" })));
  await settle(4);
  expect(calls).toEqual(["decide:changes"]);
});

test("only the current version shows, the previous one a quiet click away", async () => {
  const { main } = await go(review({ version: 2, versions: [version(1), version(2)] }));
  const m = within(main);
  expect(m.queryByRole("radiogroup", { name: "Versão" })).toBeNull();
  expect(m.getByText("V2")).toBeTruthy();
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Ver versão anterior" })));
  await settle(2);
  expect(m.getByText("V1")).toBeTruthy();
  // An older version takes no decision.
  expect(m.queryByRole("button", { name: "Aprovar" })).toBeNull();
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Voltar à versão atual" })));
  await settle(2);
  expect(m.getByRole("button", { name: "Aprovar" })).toBeTruthy();
});

test("comment arrows pause and seek by note, including ties, without mixing versions or whole-video notes", async () => {
  const { main } = await go(
    review({
      version: 2,
      versions: [version(1), version(2)],
      notes: [
        note({ version: 2, atMs: 12001, endMs: 15000, body: "Alongar o corte" }),
        note({ version: 1, atMs: 100, body: "Antes" }),
        note({ version: 2, atMs: null, body: "Vídeo todo" }),
        note({ version: 2, atMs: 12000, body: "Abrir a cena" }),
        note({ version: 2, atMs: 12000, body: "Acertar a legenda" }),
      ],
    }),
  );
  const m = within(main);
  const video = main.querySelector("video") as HTMLVideoElement;
  let paused = false;
  video.pause = () => {
    paused = true;
  };
  const nav = () => within(main.querySelector(".vr-comments") as HTMLElement);
  const next = () => nav().getByRole("button", { name: "Próximo comentário" }) as HTMLButtonElement;
  const previous = () => nav().getByRole("button", { name: "Comentário anterior" }) as HTMLButtonElement;
  expect(nav().getByText("3 comentários")).toBeTruthy();
  expect(previous().disabled).toBe(true);
  await act(async () => fireEvent.click(next()));
  expect(paused).toBe(true);
  expect(video.currentTime).toBe(12);
  expect(nav().getByText("Comentário 1 de 3")).toBeTruthy();
  expect(nav().getByText("Abrir a cena")).toBeTruthy();
  expect(previous().disabled).toBe(true);
  await act(async () => fireEvent.click(next()));
  expect(nav().getByText("Acertar a legenda")).toBeTruthy();
  expect(video.currentTime).toBe(12);
  await act(async () => fireEvent.click(next()));
  expect(nav().getByText("Comentário 3 de 3")).toBeTruthy();
  expect(next().disabled).toBe(true);
  expect(video.currentTime).toBe(12.001);
  await act(async () => fireEvent.click(previous()));
  expect(nav().getByText("Comentário 2 de 3")).toBeTruthy();
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Ver versão anterior" })));
  expect(nav().getByText("1 comentário")).toBeTruthy();
  await act(async () => fireEvent.click(next()));
  expect(nav().getByText("Comentário 1 de 1")).toBeTruthy();
  expect((main.querySelector("video") as HTMLVideoElement).currentTime).toBe(0.1);
  expect(next().disabled).toBe(true);
  expect(previous().disabled).toBe(true);
});

test("no comment controls for notes about the whole video", async () => {
  const { main } = await go(review({ notes: [note({ body: "Ajustar as cores" })] }));
  expect(main.querySelector(".vr-comments")).toBeNull();
});

test("scrubbing between two comments makes the arrows seek to either side, including the first frame", async () => {
  const { main } = await go(
    review({
      notes: [note({ atMs: 0, body: "Abertura" }), note({ atMs: 6400, body: "Fechamento" })],
    }),
  );
  const video = main.querySelector("video") as HTMLVideoElement;
  const middle = async () => {
    video.currentTime = 3.2;
    await act(async () => fireEvent.seeked(video));
  };
  const nav = within(main.querySelector(".vr-comments") as HTMLElement);
  await middle();
  await act(async () => fireEvent.click(nav.getByRole("button", { name: "Comentário anterior" })));
  expect(video.currentTime).toBe(0);
  expect(nav.getByText("Comentário 1 de 2")).toBeTruthy();
  await middle();
  await act(async () => fireEvent.click(nav.getByRole("button", { name: "Próximo comentário" })));
  expect(video.currentTime).toBe(6.4);
  expect(nav.getByText("Comentário 2 de 2")).toBeTruthy();
});

test("the comparison shares time and audio between two cuts and leaves the decision to the reviewer", async () => {
  const { main, calls } = await go(
    review({
      version: 3,
      versions: [version(1), version(2), version(3)],
      notes: [
        note({ version: 2, atMs: 6300, endMs: 7800, body: "Diminuir a marca", sent: true }),
        note({ version: 2, atMs: 9300, body: "Trocar o lettering", sent: true }),
        note({ version: 2, body: "Rascunho particular" }),
        note({ version: 1, body: "Outro pedido", sent: true }),
      ],
    }),
  );
  await act(async () => fireEvent.click(within(main).getByRole("button", { name: "Comparar versões" })));
  await settle(3);
  const dialog = screen().getByRole("dialog", { name: "Comparar versões" });
  const d = within(dialog);
  const [a, b] = dialog.querySelectorAll("video");
  if (!a || !b) throw new Error("Missing cuts");
  expect(a.getAttribute("aria-label")).toBe("Antes · V2");
  expect(b.getAttribute("aria-label")).toBe("Depois · V3");
  expect(d.queryByText("Rascunho particular")).toBeNull();
  expect(d.queryByText("Outro pedido")).toBeNull();
  expect(d.queryByRole("button", { name: "Aprovar" })).toBeNull();
  for (const v of [a, b]) {
    Object.defineProperties(v, { duration: { value: v === a ? 12 : 8 }, currentTime: { value: 0, writable: true } });
    await act(async () => fireEvent.loadedMetadata(v));
  }
  expect(d.getByRole("button", { name: "Conferir com IA" })).toBeTruthy();
  await act(async () => fireEvent.click(d.getByRole("button", { name: /Diminuir a marca/ })));
  expect([a.currentTime, b.currentTime]).toEqual([6.3, 6.3]);
  await act(async () => fireEvent.click(d.getByRole("button", { name: /Trocar o lettering/ })));
  expect([a.currentTime, b.currentTime]).toEqual([9.3, 8]);
  expect(d.getByText("Fim · V3")).toBeTruthy();
  await act(async () => fireEvent.click(d.getByRole("radio", { name: "V2" })));
  expect(a.muted).toBe(false);
  expect(b.muted).toBe(true);
  await act(async () => fireEvent.change(d.getByRole("slider"), { target: { value: "2700" } }));
  expect([a.currentTime, b.currentTime]).toEqual([2.7, 2.7]);
  for (const v of [a, b]) {
    let paused = true;
    Object.defineProperties(v, {
      paused: { get: () => paused },
      play: {
        value: async () => {
          paused = false;
        },
      },
      pause: {
        value: () => {
          paused = true;
        },
      },
    });
  }
  await act(async () => fireEvent.click(d.getByRole("button", { name: "Tocar" })));
  expect([a.paused, b.paused]).toEqual([false, false]);
  a.currentTime = 3.1;
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  expect(b.currentTime).toBe(3.1);
  await act(async () => fireEvent.click(d.getByRole("button", { name: "Pausar" })));
  expect([a.paused, b.paused]).toEqual([true, true]);
  expect(calls).toEqual([]);
});

test("comparison only appears after a revision", async () => {
  const { main } = await go(review());
  expect(within(main).queryByRole("button", { name: "Comparar versões" })).toBeNull();
});

test("the evidence sample prioritizes a chosen point, deduplicates pins and excludes the unpaired tail", () => {
  const requests = [note({ atMs: 0 }), note({ atMs: 1600, endMs: 2100 }), note({ atMs: 1600 }), note({ atMs: 5000 })];
  expect(samplePlaces(requests, true, 1000, 5000)).toEqual([1000, 0, 1600, 2100, 2500, 4999]);
  expect(samplePlaces([note({ page: 9 }), note({ page: 60 })], false, 13, 16)).toEqual([13, 9, 1, 2, 3, 4, 5, 6, 7]);
});

test("checking sends sampled frames and only requested data through the agent DM, never a decision", async () => {
  const { api, main, calls } = await go(
    review({
      version: 2,
      versions: [version(1), { ...version(2), note: "Mudei a cor" }],
      notes: [
        note({
          atMs: 1600,
          body: "Trocar o tom @everyone",
          kind: "color",
          x: 0.7,
          y: 0.2,
          areaWidth: 0.4,
          areaHeight: 0.2,
          sent: true,
          fromClient: true,
        }),
        note({ atMs: 2000, body: "Rascunho" }),
        note({ version: 2, body: "Outro pedido", sent: true }),
      ],
    }),
  );
  await act(async () => fireEvent.click(within(main).getByRole("button", { name: "Comparar versões" })));
  await settle(3);
  const el = screen().getByRole("dialog", { name: "Comparar versões" });
  const d = within(el);
  const cuts = [...el.querySelectorAll("video")];
  for (const v of cuts) {
    let time = 0;
    Object.defineProperties(v, {
      duration: { value: 5 },
      readyState: { value: 3 },
      videoWidth: { value: 1080 },
      videoHeight: { value: 1920 },
      currentTime: {
        get: () => time,
        set: (next: number) => {
          time = next;
          queueMicrotask(() => v.dispatchEvent(new Event("seeked")));
        },
      },
    });
    await act(async () => fireEvent.loadedMetadata(v));
  }
  const proto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
  const old = { getContext: proto.getContext, toBlob: proto.toBlob };
  const frames: string[] = [];
  proto.getContext = () => ({
    fillRect() {},
    drawImage: (v: HTMLVideoElement) => {
      frames.push(`${cuts.indexOf(v)}:${v.currentTime}`);
    },
  });
  proto.toBlob = (done: BlobCallback) => done(new Blob(["jpeg"], { type: "image/jpeg" }));
  const uploads: File[] = [];
  let dm = "";
  const original = api.chat.post;
  const messages: string[] = [];
  api.artifacts.uploadBatch = async (o, files, options) => {
    uploads.push(...files);
    dm = options?.channelId ?? "";
    return { artifacts: await Promise.all(files.map((file) => api.artifacts.upload(o, file, options))) };
  };
  api.chat.post = async (o, channelId, input) => {
    expect(channelId).toBe(dm);
    expect(channelId).not.toBe(ENG_ID);
    expect(input.attachments?.length).toBe(uploads.length);
    messages.push(input.body);
    return original(o, channelId, input);
  };
  try {
    await act(async () => fireEvent.click(d.getByRole("button", { name: /Trocar o tom/ })));
    await act(async () => fireEvent.click(d.getByRole("button", { name: "Conferir com IA" })));
    await settle(12);
    expect(frames.slice(0, 2)).toEqual(["0:1.6", "1:1.6"]);
    expect(cuts.map((v) => v.currentTime)).toEqual([1.6, 1.6]);
    expect(uploads.map((f) => f.name)).toEqual(["review.json", "1600ms.jpg", "0ms.jpg", "2500ms.jpg", "4999ms.jpg"]);
    const data = (await uploads[0]?.text()) ?? "";
    expect(JSON.parse(data).requests).toMatchObject([
      { body: "Trocar o tom @everyone", atMs: 1600, kind: "color", x: 0.7, y: 0.2, areaWidth: 0.4, areaHeight: 0.2 },
    ]);
    expect(data).not.toContain("Rascunho");
    expect(data).not.toContain("Outro pedido");
    expect(data).toContain("Mudei a cor");
    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toContain("@everyone");
    expect(messages[0]).toContain("Não edite, aprove");
    expect(d.getByRole("link", { name: "Ver na conversa" }).getAttribute("href")).toContain("/dm/agent/");
    expect(calls).toEqual([]);
  } finally {
    Object.assign(proto, old);
  }
});

async function openFilm(over: Partial<VideoReview> = {}) {
  const film = review({
    versions: [
      {
        ...version(1),
        scenes: [
          { label: "Entrada", startMs: 0, endMs: 40000, approved: false },
          { label: "Encontro", startMs: 40000, endMs: 90000, approved: false },
          { label: "Saída", startMs: 90000, endMs: 120000, approved: true },
        ],
      },
    ],
    notes: [note({ atMs: 40000, body: "Respirar antes da fala" }), note({ body: "Mudar a cor geral" })],
    ...over,
  });
  const result = await go(film, false, true);
  const video = result.main.querySelector("video") as HTMLVideoElement;
  Object.defineProperty(video, "duration", { value: 120 });
  await act(async () => fireEvent.loadedMetadata(video));
  const m = within(result.main);
  const click = async (name: string | RegExp) => {
    await act(async () => fireEvent.click(m.getByRole("button", { name })));
    await settle(3);
  };
  return { ...result, video, film, m, click };
}

test("scene approval persists independently and approving the file confirms the current version and notes", async () => {
  const { main, video, m, calls, click } = await openFilm();
  expect(m.queryByText("Respirar antes da fala")).toBeNull();
  await click("Próxima pendência");
  expect(video.currentTime).toBe(40);
  await act(async () => fireEvent.seeked(video));
  expect(main.querySelector(".vr-notes")?.textContent).toContain("Respirar antes da fala");
  expect(m.queryByText("Mudar a cor geral")).toBeNull();
  await click("Aprovar cena");
  expect(calls).toEqual(["scenes:1:3:2"]);
  expect(main.querySelector(".vr-shot[aria-current]")?.textContent).toContain("Aprovada");
  await click("Reabrir cena");
  expect(calls.at(-1)).toBe("scenes:1:3:1");
  await click("Aprovar vídeo");
  const dialog = within(screen().getByRole("dialog"));
  expect(dialog.getByText(/notas pendentes/)).toBeTruthy();
  expect(calls).toHaveLength(2);
  await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Aprovar vídeo" })));
  await settle(3);
  expect(calls.at(-1)).toBe("decide:approve");
});

test("editing direction is editable in a timed request and only reaches the editor on send", async () => {
  const { api, calls, click, m } = await openFilm();
  const saved: unknown[] = [];
  if (!api.videoReviews) throw new Error("Missing client");
  api.videoReviews.addNote = async (_o, _r, input) => {
    saved.push(input);
    return note({ body: input.body });
  };
  await click("Pedir ajustes");
  await click("Direção de edição");
  await act(async () => fireEvent.click(m.getByText("Mais rápido")));
  await act(async () => fireEvent.click(m.getByText("Menos")));
  await click("Adicionar à nota");
  const field = m.getByRole("textbox", { name: "O que muda?" }) as HTMLTextAreaElement;
  expect(field.value).toContain("Mais rápido");
  expect(field.value).toContain("Menos");
  expect(calls).toEqual([]);
  expect(saved).toEqual([]);
  fireEvent.change(field, { target: { value: "Acelerar só a entrada" } });
  await click("Salvar e continuar");
  expect(saved).toMatchObject([{ version: 1, atMs: 0, endMs: 40000, body: "Acelerar só a entrada" }]);
  expect(calls).toEqual([]);
});

test("a legacy long file can be split and labeled without a new upload", async () => {
  const { main, video, calls, click } = await openFilm({ versions: [version(1)] });
  expect(main.querySelectorAll(".vr-shot")).toHaveLength(2);
  video.currentTime = 12.25;
  await act(async () => fireEvent.seeked(video));
  await click("Editar cena");
  const dialog = within(screen().getByRole("dialog"));
  fireEvent.change(dialog.getByRole("textbox", { name: "Nome da cena" }), { target: { value: "Prólogo" } });
  await act(async () => fireEvent.click(dialog.getByRole("button", { name: /Dividir aqui/ })));
  await settle(5);
  expect(calls).toEqual(["scenes:1:3:0"]);
  expect(main.querySelector(".vr-shot")?.textContent).toContain("Prólogo");
});

test("possible caption warnings point to an editable false-alarm note without submitting anything", async () => {
  const { video, click, calls, m } = await openFilm({
    versions: [{ ...version(1), captionAlerts: [{ atMs: 8355, endMs: 9000, code: "low_caption_contrast" }] }],
  });
  fireEvent.click(m.getByText(/Verificar possíveis legendas/, { selector: "summary" }));
  await click("Reportar falso alerta");
  expect(video.currentTime).toBe(8.355);
  expect((m.getByRole("textbox", { name: "O que muda?" }) as HTMLTextAreaElement).value).toContain("não há texto");
  expect(calls).toEqual([]);
});

test("a partial QA reading links straight to the unmeasured remainder", async () => {
  const { click, video } = await openFilm({ versions: [{ ...version(1), checkedUntilMs: 60000 }] });
  await click(/Revisar o restante/);
  expect(video.currentTime).toBe(60);
});

test("episode slots stay in place, protect unsaved comments and never silently skip a missing file", async () => {
  const film = { title: "Travessia", part: 1, total: 3 };
  const { main, video, m, click, calls } = await openFilm({
    film,
    filmParts: [review({ id: "third", title: "Volta", film: { ...film, part: 3 } })],
  });
  expect(main.querySelectorAll(".vr-shot")).toHaveLength(3);
  expect(m.getByRole("button", { name: "Próximo trecho" }).hasAttribute("disabled")).toBe(true);
  expect(m.getByRole("button", { name: /Aguardando vídeo/ }).hasAttribute("disabled")).toBe(true);
  await click(/Comentar ·/);
  expect(m.getByText("Timeline").closest("button")?.hasAttribute("disabled")).toBe(true);
  expect(m.getByRole("button", { name: /Volta.*Com notas|03 Volta/ }).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(m.getByRole("textbox", { name: "O que muda?" }), { key: "Escape" });
  await settle(3);
  Object.defineProperty(video, "play", { value: () => Promise.resolve() });
  await click("Reproduzir em sequência");
  await act(async () => fireEvent.ended(video));
  await settle(5);
  expect(screen().getByText(/ainda não tem vídeo/)).toBeTruthy();
  expect(calls).toEqual([]);
});

test("editing direction can use the nearest approved earlier part, with its version and no automatic send", async () => {
  const film = { title: "Travessia", part: 3, total: 3 };
  const first = review({ id: "approved", film: { ...film, part: 1 }, status: "approved", version: 2 });
  const second = review({ id: "waiting", film: { ...film, part: 2 } });
  const { click, m, calls } = await openFilm({ film, filmParts: [first, second] });
  await click("Pedir ajustes");
  await click("Direção de edição");
  await click("Seguir estilo do trecho 1");
  const draft = (m.getByRole("textbox", { name: "O que muda?" }) as HTMLTextAreaElement).value;
  expect(draft).toContain("V2 aprovada");
  expect(draft).toContain("review_id approved");
  expect(calls).toEqual([]);
});

test("the classic review URL keeps its original decisions even when the file has Studio chapters", async () => {
  const { main } = await go(
    review({
      versions: [
        {
          ...version(1),
          scenes: [
            { startMs: 0, endMs: 3000, label: "Abertura", approved: true },
            { startMs: 3000, endMs: 9000, label: "Encerramento", approved: false },
          ],
        },
      ],
    }),
  );
  expect(within(main).getByRole("button", { name: "Aprovar" })).toBeTruthy();
  expect(within(main).getByRole("button", { name: "Pedir mudanças" })).toBeTruthy();
  expect(main.querySelector(".vr-story, .vr-current, [data-plus]")).toBeNull();
  expect(main.querySelector(".ac-back")?.getAttribute("href")).toBe(`/org/${ORG_ID}/review`);
});

test("frame highlights survive forward and reverse seeks across exact point and range edges", async () => {
  const notes = [
    note({ atMs: 1000, body: "point" }),
    note({ atMs: 300, endMs: 1700, body: "range" }),
    note({ atMs: 1700, body: "next" }),
    note({ atMs: null, body: "whole" }),
  ];
  const { main } = await go(review({ notes }));
  const video = main.querySelector("video") as HTMLVideoElement;
  const track = main.querySelector(".vr-scrub") as HTMLElement;
  const marks = [...track.querySelectorAll(".vr-scrub__tick,.vr-scrub__band")];
  expect(marks.length).toBe(3);
  for (const t of [0, 299, 300, 301, 999, 1000, 1001, 1699, 1700, 1701, 2399, 2400, 1700, 1699, 300, 0]) {
    video.currentTime = t / 1000;
    await act(async () => fireEvent.seeked(video));
    const exact = notes.find((n) => n.atMs === t);
    const wanted = exact
      ? [exact]
      : notes.filter(
          (n) => n.atMs !== null && (n.endMs === null ? Math.abs(n.atMs - t) < 700 : t >= n.atMs && t <= n.endMs),
        );
    const active = [...main.querySelectorAll('.vr-note[data-active="true"] .vr-note__body')];
    expect(active.map((x) => x.textContent)).toEqual(wanted.map((n) => n.body));
    expect(track.getAttribute("aria-valuenow")).toBe(String(t));
    expect(marks.every((el) => el.isConnected)).toBe(true);
  }
});

test("playback reuses unchanged marks but repositions them on resize and removes them after the last frame", async () => {
  let reads = 0;
  const notes = Array.from({ length: 16 }, (_, i) => {
    const n = note({ atMs: 1000, endMs: 5000, x: i / 16, y: 0.5 });
    return Object.defineProperty(n, "x", {
      get() {
        reads++;
        return i / 16;
      },
    });
  });
  const row = review({ notes });
  const { picture, video } = await squareFrame(row, () => row);
  const seek = async (ms: number) => {
    video.currentTime = ms / 1000;
    await act(async () => fireEvent.seeked(video));
    return Array.from(picture.querySelectorAll<HTMLElement>(".vr-ring"), (mark) => mark.style.left);
  };
  expect(await seek(999)).toEqual([]);
  const active = await seek(1001);
  expect(active).toHaveLength(notes.length);
  expect(active[0]).toBe("25%");
  reads = 0;
  for (const ms of [1018, 4910, 2500, 4999]) expect(await seek(ms)).toEqual(active);
  expect(reads).toBe(0);
  place(picture, box(100, 50, 200, 200));
  place(video, box(100, 50, 200, 200));
  await act(async () => fireEvent.loadedMetadata(video));
  expect((await seek(5000))[0]).toBe("0%");
  expect(reads).toBeGreaterThan(0);
  expect(await seek(5001)).toEqual([]);
});
