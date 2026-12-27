import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReview } from "@dougbot/client";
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

const go = async (r: VideoReview, advanced = false) => {
  const api = createFakeApi(withChatPrefs(seedState(), advanced ? { advanced: true } : {})) as ApiClient;
  const calls: string[] = [];
  api.videoReviews = {
    list: async () => ({ reviews: [r] }),
    get: async () => r,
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
  await renderApp(`/org/${ORG_ID}/review/${REVIEW_ID}`, { api });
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

test("automatic warnings seek within this version without creating a reviewer note", async () => {
  const warnings = [
    { code: "mid_shot_freeze", atMs: 86900 },
    { code: "low_caption_contrast", atMs: 0 },
    { code: "missing_audio", atMs: null },
    ...Array.from({ length: 27 }, (_, i) => ({ code: "unmotivated_punch_in", atMs: (i + 1) * 4000 })),
  ];
  const { main, calls } = await go(review({ version: 2, versions: [version(1), { ...version(2), warnings }] }));
  const m = within(main);
  const video = main.querySelector("video") as HTMLVideoElement;
  Object.defineProperty(video, "currentTime", { configurable: true, value: 0, writable: true });
  const title = m.getByText("Avisos automáticos");
  await act(async () => fireEvent.click(title));
  await settle(2);
  expect(m.getByText("Sem faixa de áudio")).toBeTruthy();
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Possível congelamento · 1:26.9" })));
  expect(video.currentTime).toBe(86.9);
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Possível contraste baixo no texto · 0:00.0" })));
  expect(video.currentTime).toBe(0);
  expect(calls).toEqual([]);
  await act(async () => fireEvent.click(m.getByRole("button", { name: "Ver versão anterior" })));
  await settle(2);
  expect(m.queryByText("Avisos automáticos")).toBeNull();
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
      { body: "Trocar o tom @everyone", atMs: 1600, kind: "color", x: 0.7, y: 0.2 },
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
