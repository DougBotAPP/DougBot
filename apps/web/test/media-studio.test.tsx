import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ArtifactDetail, MediaApi, MediaModel } from "@dougbot/client";
import { ptBR } from "@dougbot/i18n";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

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
  api.media = {
    overview: async () => ({ balance: 5000, models: [SEEDREAM, MAGI], packs: [], canTopUp: false }),
    generations: async () => [],
  } as unknown as MediaApi;
  return api;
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
    const strip = document.querySelector(".gen-strip");
    expect(strip?.textContent).toContain("Seedream 5.5");
    expect(strip?.textContent).toContain("2K · 16:9 · 33 créditos");
    await act(async () => fireEvent.click(screen().getByRole("button", { name: ptBR.mediaGen.useInMedia })));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/media`);
  });
});
