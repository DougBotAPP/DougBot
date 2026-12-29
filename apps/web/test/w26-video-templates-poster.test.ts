import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ApiClient, VideoTemplateView } from "@dougbot/client";
import { videoTemplatePosterUrl } from "@dougbot/ui/blocks/spec";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedLegacyState, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

const ROOT = join(import.meta.dir, "..", "..", "..");
const PUBLIC_VT = join(ROOT, "apps/web/public/video-templates");

const TEMPLATE_IDS = [
  "edit-falando-premium",
  "lettering-gigante",
  "corte-live-viral",
  "edicao-3d-cinema",
  "tela-dividida-motion",
  "motion-kinetic-type",
  "editorial-papel",
  "promo-lancamento",
  "depoimento-historia",
  "documentario-vlog",
  "explicativa-3d",
  "tour-de-imovel",
  "cena-criada-ia",
] as const;

let restoreMatchMedia: (() => void) | null = null;

function mockReducedMotion(matches: boolean) {
  const prev = window.matchMedia;
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes("prefers-reduced-motion: reduce") ? matches : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
  restoreMatchMedia = () => {
    window.matchMedia = prev;
  };
}

afterEach(() => {
  restoreMatchMedia?.();
  restoreMatchMedia = null;
  cleanup();
});

async function renderVideoTemplatesBlock() {
  const state = seedState();
  const api = createFakeApi(state);
  api.artifacts.blockState = async (_orgId, id, version) => ({ id, version, state: {}, changes: {}, rev: 0 });
  api.artifacts.setBlockState = async (_orgId, id, version, values) => ({
    id,
    version,
    state: { ...values },
    changes: {},
    rev: 1,
  });
  api.artifacts.reply = async () => ({ id: "msg-1" });

  const created = await api.artifacts.create(ORG_ID, {
    title: "Estilos de edição",
    channelId: ENG_ID,
    content: {
      kind: "block",
      spec: {
        parts: [
          {
            type: "video_templates",
            recommended: "edit-falando-premium",
            items: [
              {
                id: "edit-falando-premium",
                name: "Edit Falando Premium",
                aspect: "9:16",
                previewUrl: "/video-templates/edit-falando-premium.webp",
              },
              {
                id: "editorial-papel",
                name: "Editorial Papel",
                aspect: "9:16",
                previewUrl: "/video-templates/editorial-papel.webp",
              },
            ],
          },
        ],
      },
    },
  });
  state.messages.push({
    id: `m-${created.id}`,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ATLAS_ID },
    body: "Escolha um estilo:",
    mentionedAgentIds: [],
    agentRunId: `r-${created.id}`,
    meta: { artifacts: [{ id: created.id, version: 1 }] },
    createdAt: new Date().toISOString(),
  });

  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(10);
  const block = document.querySelector<HTMLElement>(".live-block");
  if (!block) throw new Error("SpecBlock did not render");
  return block;
}

const GALLERY_TEMPLATES = [
  {
    id: "edit-falando-premium",
    name: "Edit Falando Premium",
    summary: "Câmera virtual suave.",
    bestFor: "Talking head",
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: "/video-templates/edit-falando-premium.webp",
    skillSlug: "edit-falando",
    tags: ["Câmera virtual"],
  },
  {
    id: "promo-lancamento",
    name: "Promo de Lançamento",
    summary: "Manifesto com texto cinético.",
    bestFor: "Lançamentos",
    aspect: "16:9",
    durationPreviewSec: 8,
    previewUrl: "/video-templates/promo-lancamento.webp",
    skillSlug: "promo",
    tags: ["Speed ramp"],
  },
] as unknown as VideoTemplateView[];

async function openTemplateGallery() {
  const api = createFakeApi(seedLegacyState()) as ApiClient;
  api.videoReviews = {
    ...api.videoReviews,
    list: async () => ({ reviews: [] }),
    templates: async () => ({ templates: GALLERY_TEMPLATES }),
  } as ApiClient["videoReviews"];
  await renderApp(`/org/${ORG_ID}/review?view=list`, { api });
  await settle(10);
  const list = within(screen().getByRole("main"));
  await act(async () => fireEvent.click(list.getByRole("button", { name: "Estilos do Sony" })));
  await settle(6);
  return screen().getByRole("dialog", { name: "Estilos de edição do Sony" });
}

describe("video template static posters & hover-only animation", () => {
  test("videoTemplatePosterUrl maps /video-templates/*.webp to *-poster.webp and degrades safely", () => {
    expect(videoTemplatePosterUrl("/video-templates/edit-falando-premium.webp")).toBe(
      "/video-templates/edit-falando-premium-poster.webp",
    );
    expect(videoTemplatePosterUrl("/video-templates/edit-falando-premium-poster.webp")).toBe(
      "/video-templates/edit-falando-premium-poster.webp",
    );
    expect(videoTemplatePosterUrl("/video-templates/legacy.gif")).toBe("/video-templates/legacy.gif");
    expect(videoTemplatePosterUrl("https://cdn.example/video-templates/foo.webp")).toBe(
      "https://cdn.example/video-templates/foo.webp",
    );
    expect(videoTemplatePosterUrl("/other/clip.webp")).toBe("/other/clip.webp");
    expect(videoTemplatePosterUrl("")).toBe("");
  });

  test("all 13 video templates have lightweight static first-frame posters beside their animated WebP", () => {
    let posterTotal = 0;
    for (const id of TEMPLATE_IDS) {
      const posterPath = join(PUBLIC_VT, `${id}-poster.webp`);
      const animPath = join(PUBLIC_VT, `${id}.webp`);
      expect(existsSync(posterPath)).toBe(true);
      expect(existsSync(animPath)).toBe(true);
      const posterSize = statSync(posterPath).size;
      expect(posterSize).toBeGreaterThan(500);
      expect(posterSize).toBeLessThan(30_000);
      posterTotal += posterSize;
      const bytes = readFileSync(posterPath);
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
      expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
      // Static single-frame poster: never carries ANIM or ANMF chunks.
      expect(bytes.includes(Buffer.from("ANIM", "latin1"))).toBe(false);
      expect(bytes.includes(Buffer.from("ANMF", "latin1"))).toBe(false);
    }
    expect(posterTotal).toBeLessThan(250_000);
  });

  test("SpecBlock VideoTemplates renders posters at rest and animates only one hovered/focused card", async () => {
    mockReducedMotion(false);
    const block = await renderVideoTemplatesBlock();
    const cards = Array.from(block.querySelectorAll<HTMLElement>(".sb-vt__card"));
    expect(cards).toHaveLength(2);
    const img0 = cards[0]?.querySelector("img") as HTMLImageElement;
    const img1 = cards[1]?.querySelector("img") as HTMLImageElement;

    expect(img0.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");
    expect(img1.getAttribute("src")).toBe("/video-templates/editorial-papel-poster.webp");
    expect(img0.getAttribute("loading")).toBe("lazy");
    expect(img0.getAttribute("decoding")).toBe("async");

    // Hover card 0 -> only card 0 animates.
    fireEvent.mouseEnter(cards[0] as HTMLElement);
    expect(img0.getAttribute("src")).toBe("/video-templates/edit-falando-premium.webp");
    expect(img1.getAttribute("src")).toBe("/video-templates/editorial-papel-poster.webp");

    // Leave card 0 -> both back to static poster.
    fireEvent.mouseLeave(cards[0] as HTMLElement);
    expect(img0.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");
    expect(img1.getAttribute("src")).toBe("/video-templates/editorial-papel-poster.webp");

    // Keyboard focus card 1's button -> only card 1 animates; blur restores poster.
    const btn1 = cards[1]?.querySelector("button") as HTMLButtonElement;
    fireEvent.focus(btn1);
    expect(img0.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");
    expect(img1.getAttribute("src")).toBe("/video-templates/editorial-papel.webp");
    fireEvent.blur(btn1);
    expect(img1.getAttribute("src")).toBe("/video-templates/editorial-papel-poster.webp");
  });

  test("SpecBlock VideoTemplates stays on static poster when prefers-reduced-motion: reduce matches", async () => {
    mockReducedMotion(true);
    const block = await renderVideoTemplatesBlock();
    const card = block.querySelector<HTMLElement>(".sb-vt__card");
    const img = card?.querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");
    fireEvent.mouseEnter(card as HTMLElement);
    fireEvent.focus(card as HTMLElement);
    expect(img.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");
  });

  test("TemplateGalleryDialog renders posters at rest, animates on hover/focus, and respects reduced motion", async () => {
    mockReducedMotion(false);
    const dialog = await openTemplateGallery();
    const cards = Array.from(dialog.querySelectorAll<HTMLElement>(".vr-style"));
    expect(cards).toHaveLength(2);
    const img0 = cards[0]?.querySelector("img") as HTMLImageElement;
    const img1 = cards[1]?.querySelector("img") as HTMLImageElement;

    expect(img0.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");
    expect(img1.getAttribute("src")).toBe("/video-templates/promo-lancamento-poster.webp");

    fireEvent.mouseEnter(cards[0] as HTMLElement);
    expect(img0.getAttribute("src")).toBe("/video-templates/edit-falando-premium.webp");
    expect(img1.getAttribute("src")).toBe("/video-templates/promo-lancamento-poster.webp");

    fireEvent.mouseLeave(cards[0] as HTMLElement);
    expect(img0.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");

    fireEvent.focus(cards[1] as HTMLElement);
    expect(img1.getAttribute("src")).toBe("/video-templates/promo-lancamento.webp");
    fireEvent.blur(cards[1] as HTMLElement);
    expect(img1.getAttribute("src")).toBe("/video-templates/promo-lancamento-poster.webp");

    cleanup();
    mockReducedMotion(true);
    const calmDialog = await openTemplateGallery();
    const calmCard = calmDialog.querySelector<HTMLElement>(".vr-style");
    const calmImg = calmCard?.querySelector("img") as HTMLImageElement;
    fireEvent.mouseEnter(calmCard as HTMLElement);
    expect(calmImg.getAttribute("src")).toBe("/video-templates/edit-falando-premium-poster.webp");
  });

  test("spec-block.css roll keyframe is compositor-only and mobile SpecBlock virtualizes VideoTemplates", () => {
    const css = readFileSync(join(ROOT, "apps/web/src/components/blocks/spec-block.css"), "utf8");
    const rollMatch = css.match(/@keyframes spec-block-roll \{[\s\S]*?\n\}/);
    expect(rollMatch).toBeTruthy();
    expect(rollMatch?.[0]).not.toContain("filter:");
    expect(rollMatch?.[0]).not.toContain("blur(");

    const webSpec = readFileSync(join(ROOT, "apps/web/src/components/blocks/SpecBlock.tsx"), "utf8");
    expect(webSpec).toContain("<Say.Provider value={sayValue}>");
    expect(webSpec).toContain("<Acts.Provider value={actsValue}>");

    const mobileSpec = readFileSync(join(ROOT, "apps/mobile/src/features/blocks/SpecBlock.tsx"), "utf8");
    expect(mobileSpec).toContain("<FlatList");
    expect(mobileSpec).toContain("windowSize={3}");
    expect(mobileSpec).toContain("initialNumToRender={2}");
    expect(mobileSpec).toContain("maxToRenderPerBatch={2}");
    expect(mobileSpec).toContain('removeClippedSubviews={Platform.OS === "android"}');
    expect(mobileSpec).toContain("onViewableItemsChanged={onViewableItemsChanged}");
    expect(mobileSpec).toContain("viewabilityConfig={viewabilityConfig}");
    expect(mobileSpec).toContain("useLivePaused()");
    expect(mobileSpec).toContain("autoplay={shouldPlay}");
    expect(mobileSpec).toContain("recyclingKey={item.id}");
    expect(mobileSpec).toContain('cachePolicy="disk"');
    expect(mobileSpec).toContain("<Copy.Provider value={copyValue}>");
    expect(mobileSpec).toContain("<CurrentUser.Provider value={currentUser}>");
    expect(mobileSpec).toContain("sentTimeFormatters");
    expect(mobileSpec).toContain("if (next !== atRef.current)");
  });
});
