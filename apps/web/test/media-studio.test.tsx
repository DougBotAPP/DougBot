import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type ArtifactDetail, type MediaApi, type MediaModel, mediaKeys } from "@dougbot/client";
import { ptBR } from "@dougbot/i18n";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { onScreen, renderApp, screen, settle } from "./render";

/** Mídia as the Zim Studio builds it (ADR doug-0011): the picker's line, the price on Gerar, the chat's caption. */

afterEach(() => cleanup());

const MAGI: MediaModel = {
  id: "magi-2",
  kind: "video",
  label: "MAGI-2",
  description: "Sand.ai. De 4 a 30s em 1080p, com som gerado junto.",
  bestFor: "Diálogo e som",
  isNew: true,
  qualities: ["1080p"],
  defaultQuality: "1080p",
  aspects: ["16:9", "9:16", "21:9"],
  durations: { min: 4, max: 30, default: 5 },
  audio: "always",
  inputs: { images: 10, videos: 5, audios: 5, firstFrame: true, lastFrame: true, framesOrRefs: true },
  modesByQuality: { "1080p": ["text_to_video", "first_n_last_frames", "multi_reference"] },
  prices: { "1080p": { perSecond: true, credits: 106, silentCredits: 106 } },
};
const SEEDREAM: MediaModel = {
  id: "seedream-5-5",
  kind: "image",
  label: "Seedream 5.5",
  description: "ByteDance.",
  bestFor: "Fotos realistas",
  qualities: ["1K", "2K"],
  defaultQuality: "2K",
  aspects: ["1:1", "16:9"],
  maxRefs: 10,
  prices: { "1K": 19, "2K": 33 },
};

const withMedia = (api: ReturnType<typeof createFakeApi>) => {
  const media = {
    overview: async () => ({ balance: 5000, models: [SEEDREAM, MAGI], packs: [], canTopUp: false }),
    generations: async () => [],
  } as unknown as MediaApi;
  return Object.assign(api, { media });
};

describe("the Mídia page", () => {
  test("Gerar carries the price, and the prompt counts its characters", async () => {
    const api = withMedia(createFakeApi(seedState({ authConfig: { wallet: "direct", zimMedia: true } })));
    await renderApp(`/org/${ORG_ID}/media`, { api });
    await settle(8);
    const form = document.querySelector(".media-form");
    expect(form?.textContent).toContain(ptBR.mediaGen.generateFor.replace("{{price}}", "33"));
    expect(document.querySelector(".media-form__count")?.textContent).toBe("0 de 4.000");
  });
});

test("the viewer brings the edit and the photo into Mídia for review, keeping the request out of the URL", async () => {
  const state = seedState({ authConfig: { wallet: "direct", zimMedia: true } });
  const api = withMedia(createFakeApi(state));
  const file = await api.artifacts.upload(
    ORG_ID,
    new File([new Uint8Array([137, 80, 78, 71])], "capa.png", { type: "image/png" }),
  );
  // The media route accepts a Drive UUID, unlike the test store's short ids.
  const id = "ad09055c-8497-4e31-bd88-d45e62ccf541";
  const get = api.artifacts.get;
  api.artifacts.get = async (org, key, version) => (key === id ? { ...file, id } : get(org, key, version));
  const refs: string[] = [];
  api.media.driveRef = async (_, key: string) => {
    refs.push(key);
    return { ref: "cover", kind: "image", name: "capa.png" };
  };
  state.messages.push({
    id: "m-cover",
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ATLAS_ID },
    body: "Foto para a capa",
    mentionedAgentIds: [],
    agentRunId: "r-cover",
    meta: { artifacts: [{ id, version: 1 }] },
    createdAt: new Date().toISOString(),
  });
  const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(10);
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "Abrir capa.png" })));
  await settle(5);
  const field = screen().getByRole("textbox", { name: ptBR.mediaGen.editRequest });
  const prompt = "Troque o céu por um pôr do sol";
  await act(async () => fireEvent.change(field, { target: { value: prompt } }));
  await act(async () => fireEvent.submit(field.closest("form") as HTMLFormElement));
  await settle(12);
  expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/media`);
  expect(router.state.location.href).not.toContain("Troque");
  expect(document.querySelector<HTMLTextAreaElement>(".media-form textarea")?.value).toBe(prompt);
  expect(refs).toEqual([id]);
});

describe("a generated picture in the chat", () => {
  test("shows its model, how it was made and its price, and opens Mídia with it as a reference", async () => {
    const state = seedState({ authConfig: { wallet: "direct", zimMedia: true } });
    const api = withMedia(createFakeApi(state));
    const created = await api.artifacts.create(ORG_ID, {
      title: "Imagem: um cão em Paris",
      channelId: ENG_ID,
      content: { kind: "document", markdown: "-" },
    });
    const base = await api.artifacts.get(ORG_ID, created.id);
    api.artifacts.get = async () =>
      ({
        ...base,
        content: { kind: "file", name: "cao.png", contentType: "image/png", size: 1000 },
        generation: {
          id: "6b1c3f7e-0d3c-4a8b-9f43-2f4d5c6e7a81",
          kind: "image",
          model: "seedream-5-5",
          prompt: "um cão em Paris",
          quality: "2K",
          aspect: "16:9",
          seconds: null,
          credits: 33,
          agentId: ATLAS_ID,
          createdAt: new Date().toISOString(),
        },
      }) as unknown as ArtifactDetail;
    state.messages.push({
      id: "m-gen",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Pronto:",
      mentionedAgentIds: [],
      agentRunId: "r-gen",
      meta: { artifacts: [{ id: created.id, version: 1 }] },
      createdAt: new Date().toISOString(),
    });
    const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(12);
    // The picture in its frame, the foot saying the model, how it was made and the price, large.
    const foot = document.querySelector(".gen-card__foot");
    expect(foot?.querySelector(".gen-card__model")?.textContent).toBe("Seedream 5.5");
    expect(foot?.querySelector(".gen-card__facts")?.textContent).toBe("Imagem · 16:9 · 2K");
    expect(foot?.querySelector(".gen-card__cost strong")?.textContent).toBe("33");
    expect(foot?.querySelector(".gen-card__cost span")?.textContent).toBe("créditos");
    await act(async () => fireEvent.click(screen().getByRole("button", { name: ptBR.mediaGen.useInMedia })));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/media`);
  });
});

describe("a generated picture whose reply carries how it was made", () => {
  test("is in its frame from the first paint, without reading the file's details", async () => {
    const state = seedState({ authConfig: { wallet: "direct", zimMedia: true } });
    const api = withMedia(createFakeApi(state));
    const created = await api.artifacts.create(ORG_ID, {
      title: "Imagem: um herói",
      channelId: ENG_ID,
      content: { kind: "document", markdown: "-" },
    });
    const reads: string[] = [];
    const get = api.artifacts.get;
    api.artifacts.get = async (org, id, version) => {
      reads.push(id);
      return get(org, id, version);
    };
    state.messages.push({
      id: "m-look",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Saiu assim:",
      mentionedAgentIds: [],
      agentRunId: "r-look",
      meta: {
        artifacts: [
          {
            id: created.id,
            version: 1,
            title: "Imagem: um herói",
            generation: {
              kind: "image",
              model: "seedream-5-5",
              quality: "2K",
              aspect: "16:9",
              seconds: null,
              credits: 33,
              createdAt: new Date().toISOString(),
            },
          },
        ],
      },
      createdAt: new Date().toISOString(),
    });
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(12);
    const foot = document.querySelector(".gen-card__foot");
    expect(foot?.querySelector(".gen-card__facts")?.textContent).toBe("Imagem · 16:9 · 2K");
    expect(foot?.querySelector(".gen-card__cost strong")?.textContent).toBe("33");
    // Never the plain file card first: the frame is all there is.
    expect(document.querySelector(".artifact-tile")).toBeNull();
    expect(reads).not.toContain(created.id);
  });
});

describe("pictures a reply holds the place of", () => {
  test("an approved video goes from the pixel Doug to its own player in the same frame", async () => {
    const state = seedState({ authConfig: { wallet: "direct", zimMedia: true } });
    const api = withMedia(createFakeApi(state));
    const file = await api.artifacts.upload(
      ORG_ID,
      new File([new Uint8Array(20)], "oculos.mp4", { type: "video/mp4" }),
      { channelId: ENG_ID },
    );
    const createdAt = new Date().toISOString();
    const model = { ...MAGI, id: "muse-video-2", label: "Muse Video 2" };
    const overview = await api.media.overview(ORG_ID);
    api.media.overview = async () => ({ ...overview, models: [model] });
    let ready = false;
    api.media.generation = async (_org, id) => ({
      id,
      kind: "video",
      model: model.id,
      prompt: "a pair of glasses",
      options: { aspect: "16:9", seconds: 12, quality: "720p" },
      credits: 1020,
      status: ready ? "succeeded" : "running",
      error: null,
      userId: null,
      agentId: ATLAS_ID,
      artifactId: ready ? file.id : null,
      createdAt,
      finishedAt: ready ? createdAt : null,
    });
    state.messages.push({
      id: "m-approved",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "",
      mentionedAgentIds: [],
      agentRunId: null,
      meta: { generations: [{ id: "g-approved", kind: "video", aspect: "16:9" }] },
      createdAt,
    });
    const { services } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(10);
    const card = document.querySelector(".gen-card") as HTMLElement;
    expect(card.querySelector(".gen-card__wait")?.textContent).toBe("Gerando seu vídeo");
    const facts = "Vídeo · 16:9 · 12 s · 720p";
    expect(card.querySelector(".gen-card__facts")?.textContent).toBe(facts);
    expect(card.querySelector(".gen-card__cost strong")?.textContent).toBe("1.020");
    ready = true;
    await act(async () => {
      await services.queryClient.invalidateQueries({ queryKey: mediaKeys.generation(ORG_ID, "g-approved") });
    });
    await settle(8);
    expect(document.querySelector(".gen-card")).toBe(card);
    expect(card.querySelector(".gen-card__facts")?.textContent).toBe(facts);
    const player = card.querySelector(".gen-card__video video") as HTMLVideoElement;
    expect(player).not.toBeNull();
    expect(card.querySelector(".gen-card__arrival")).toBeNull();
    await act(async () => fireEvent.loadedData(player));
    expect(card.querySelector(".gen-card__arrival")).not.toBeNull();
    await act(async () => fireEvent.error(player));
    expect(card.querySelector(".gen-card__wait")).toBeNull();
    expect(card.querySelector(".gen-card__arrival")).toBeNull();
  });

  test("a pending video gallery keeps its shape and only the active slide draws waves", async () => {
    const state = seedState({ authConfig: { wallet: "direct", zimMedia: true } });
    const api = withMedia(createFakeApi(state));
    const createdAt = new Date().toISOString();
    api.media.generation = async (_org, id) => ({
      id,
      kind: "video",
      model: MAGI.id,
      prompt: "ondas do mar",
      options: { aspect: "16:9", seconds: 5 },
      credits: 530,
      status: "running",
      error: null,
      userId: null,
      agentId: ATLAS_ID,
      artifactId: null,
      createdAt,
      finishedAt: null,
    });
    state.messages.push({
      id: "m-videos",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Já comecei.",
      mentionedAgentIds: [],
      agentRunId: "r-videos",
      meta: { generations: ["v-1", "v-2"].map((id) => ({ id, kind: "video", aspect: "16:9" })) },
      createdAt,
    });
    const restore = onScreen(".gen-card__wait");
    try {
      await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
      await settle(12);
    } finally {
      restore();
    }
    const card = document.querySelector(".gen-card") as HTMLElement;
    expect(card.style.getPropertyValue("--gen-ratio")).toBe(String(16 / 9));
    const waits = card.querySelectorAll(".gen-card__wait");
    expect(waits).toHaveLength(2);
    expect(waits[0]?.textContent).toBe("Gerando seu vídeo");
    const waves = () => Array.from(waits, (wait) => wait.querySelectorAll(".gen-card__wave").length);
    expect(waves()).toEqual([2, 0]);
    await act(async () => fireEvent.click(card.querySelector(".gen-card__arrow--next") as HTMLElement));
    await settle(2);
    expect(waves()).toEqual([0, 2]);
  });

  test("several are one card: a gallery with its count and dots, the credits summed, the Doug while one is made", async () => {
    const state = seedState({ authConfig: { wallet: "direct", zimMedia: true } });
    const api = withMedia(createFakeApi(state));
    const ids = ["g-1", "g-2", "g-3"];
    const made = await api.artifacts.create(ORG_ID, {
      title: "Imagem",
      channelId: ENG_ID,
      content: { kind: "document", markdown: "-" },
    });
    api.media.generation = async (_org, id) => ({
      id,
      kind: "image",
      model: "seedream-5-5",
      prompt: "um cão em Paris",
      options: { quality: "2K", aspect: "16:9" },
      credits: 33,
      // The last one is still being made.
      status: id === "g-3" ? "running" : "succeeded",
      error: null,
      userId: null,
      agentId: ATLAS_ID,
      artifactId: id === "g-3" ? null : made.id,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    });
    state.messages.push({
      id: "m-gens",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Gerando três:",
      mentionedAgentIds: [],
      agentRunId: "r-gens",
      meta: { generations: ids.map((id) => ({ id, kind: "image", aspect: "16:9" })) },
      createdAt: new Date().toISOString(),
    });
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(12);
    const cards = document.querySelectorAll(".gen-card");
    expect(cards.length).toBe(1);
    const card = cards[0] as HTMLElement;
    expect(card.style.getPropertyValue("--gen-ratio")).toBe(String(16 / 9));
    expect(card.querySelectorAll(".gen-card__slide").length).toBe(3);
    expect(card.querySelector(".gen-card__count")?.textContent).toBe("1 / 3");
    expect(card.querySelectorAll(".gen-card__dots button").length).toBe(3);
    expect(card.querySelector(".gen-card__arrow--prev")?.hasAttribute("disabled")).toBe(true);
    // The whole request's price, and how many it made.
    expect(card.querySelector(".gen-card__cost strong")?.textContent).toBe("99");
    expect(card.querySelector(".gen-card__facts")?.textContent).toBe("3 imagens · 16:9 · 2K");
    // The one still being made is the Doug in its slide, its words said to a screen reader.
    expect(card.querySelectorAll(".gen-card__wait").length).toBe(1);
    expect(card.querySelector(".gen-card__wait")?.textContent).toBe("Gerando sua imagem");
    await act(async () => fireEvent.click(card.querySelector(".gen-card__arrow--next") as HTMLElement));
    await settle(2);
    expect(card.querySelector(".gen-card__count")?.textContent).toBe("2 / 3");
  });
});
