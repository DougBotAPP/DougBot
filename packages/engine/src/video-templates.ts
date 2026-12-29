import type { Database } from "@dougbot/db";
import { BLOCK_LIMITS, type BlockPart, type BlockSpec, type VideoTemplateAspect } from "@dougbot/ui/blocks/spec";
import { getAgentCached } from "./agents";
import type { ArtifactContent, ArtifactDeps } from "./artifacts";
import { createConversationArtifact } from "./artifacts";
import { onceInListing } from "./tools/listing-memo";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "./tools/types";
import { personCardPlace } from "./works";

/**
 * The editing styles an agent offers before it edits a video: each one a skill of the house's editors, with a moving
 * 8 s preview the web app serves from `apps/web/public/video-templates/` (their sources and licenses:
 * docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md, addendum 2026-12-28).
 * The agent shows them as a live block (ADR 0113) and the person's pick comes back as their own message.
 */

export type VideoTemplateLocale = "pt" | "en";

interface Localized {
  name: string;
  summary: string;
  bestFor: string;
}

export interface VideoTemplate {
  id: string;
  pt: Localized;
  en: Localized;
  aspect: VideoTemplateAspect;
  durationPreviewSec: number;
  previewUrl: string;
  /** The editing skill that makes it. */
  skillSlug: string;
  tags: readonly string[];
  techniques: {
    speedRamp: boolean;
    smooth: boolean;
    cameraMove: boolean;
    lettering: boolean;
    motionBlur: boolean;
    waveformCut: boolean;
  };
  defaults: { fps: number; resolution: string; targetLufs: number; truePeakDbtp: number };
  /** How the camera may move in this style (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md). */
  cameraPolicy: CameraPolicy;
}

/**
 * The camera's limits for a style, read by the editor before it plans the cut and checked after the render. A scale
 * change is a punch-in (or a push) over the same shot; a person talking to the camera keeps one framing unless the
 * story or the reference asks for more.
 */
export interface CameraPolicy {
  /** Whether scale changes are part of the style when nobody asked for them. */
  zoomByDefault: boolean;
  /** Whether cuts may alternate two scales by themselves (1.00 then 1.12 then 1.00 on every pause). */
  allowAlternatingZoom: boolean;
  /** The most scale changes in one minute of the final video. */
  maxPunchesPerMin: number;
  /** The least time between two scale changes. */
  minPunchSpacingMs: number;
  /** The largest scale over the shot's full frame (1 is the frame as shot). */
  maxScale: number;
  /** The shortest a B-roll or an insert stays on screen. */
  minInsertMs: number;
  /** The shortest a return to the speaker's face lasts between two inserts. */
  minFaceReturnMs: number;
  /** Whether a B-roll clip may be used only once in a video. */
  deduplicateBroll: boolean;
}

/** No style goes past this scale, whatever it asks for, but the one whose letterings live in the shot. */
export const CAMERA_SCALE_CEILING = 1.3;
/**
 * The ceiling of a style where the letterings are part of the scene and the camera travels between them and the face:
 * open at 1.0x and tight at about 1.6x, as measured on the reference it comes from. The tight framing needs a source
 * with that much room (4K for a 1080 delivery).
 */
export const SCENE_LETTERING_SCALE_CEILING = 1.65;

/** Someone talking to the camera: one framing, a scale change only with intent, never two alternating by themselves. */
const TALKING_HEAD: CameraPolicy = {
  zoomByDefault: false,
  allowAlternatingZoom: false,
  maxPunchesPerMin: 2,
  minPunchSpacingMs: 4000,
  maxScale: 1.16,
  minInsertMs: 800,
  minFaceReturnMs: 1000,
  deduplicateBroll: true,
};
/** Calm styles (a testimonial, paper, a split screen): the camera drifts at most, never punches. */
const CALM: CameraPolicy = { ...TALKING_HEAD, maxPunchesPerMin: 0, maxScale: 1.1 };
/** A product on screen and no face: pushes into the interface, still with room between them. */
const PRODUCT: CameraPolicy = { ...TALKING_HEAD, maxScale: CAMERA_SCALE_CEILING };
/** Kinetic type with nobody on screen: scale and whips are the style itself. */
const KINETIC: CameraPolicy = {
  ...TALKING_HEAD,
  zoomByDefault: true,
  maxPunchesPerMin: 6,
  minPunchSpacingMs: 2500,
  maxScale: CAMERA_SCALE_CEILING,
};

/** Letterings in the scene: the camera opens for a word and closes on the face, phrase by phrase, never cutting. */
const SCENE_LETTERING: CameraPolicy = {
  ...TALKING_HEAD,
  zoomByDefault: true,
  allowAlternatingZoom: true,
  maxPunchesPerMin: 28,
  minPunchSpacingMs: 1200,
  maxScale: SCENE_LETTERING_SCALE_CEILING,
};

const VERTICAL = { fps: 30, resolution: "1080x1920", targetLufs: -14, truePeakDbtp: -1 } as const;
const WIDE = { fps: 30, resolution: "1920x1080", targetLufs: -14, truePeakDbtp: -1 } as const;
const preview = (id: string) => `/video-templates/${id}.webp`;

export const VIDEO_TEMPLATES: readonly VideoTemplate[] = [
  {
    id: "edit-falando-premium",
    pt: {
      name: "Edit Falando Premium",
      summary: "Câmera virtual suave, lettering do começo ao fim e cortes cravados na onda.",
      bestFor: "Pessoa falando para a câmera, entrevistas e conteúdo de autoridade",
    },
    en: {
      name: "Premium Talking Head",
      summary: "Smooth virtual camera, lettering from start to end and cuts set on the waveform.",
      bestFor: "Someone talking to camera, interviews and authority content",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("edit-falando-premium"),
    skillSlug: "edit-falando",
    tags: ["Câmera virtual", "Lettering", "Motion blur", "Waveform"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: true,
      waveformCut: true,
    },
    defaults: VERTICAL,
    cameraPolicy: TALKING_HEAD,
  },
  {
    id: "lettering-gigante",
    pt: {
      name: "Lettering Gigante",
      summary: "Palavras enormes atrás da cabeça, em arco e no peito, com a câmera indo e voltando na fala.",
      bestFor: "Anúncio de negócio local, convite, oferta e vídeo curto com energia",
    },
    en: {
      name: "Giant Lettering",
      summary: "Huge words behind the head, in an arc and on the chest, the camera moving in and out with the speech.",
      bestFor: "Local business ads, invitations, offers and short videos with energy",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("lettering-gigante"),
    skillSlug: "lettering-gigante",
    tags: ["Texto atrás da cabeça", "Câmera viva", "Motion blur", "Recorte"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: true,
      waveformCut: true,
    },
    defaults: VERTICAL,
    cameraPolicy: SCENE_LETTERING,
  },
  {
    id: "corte-live-viral",
    pt: {
      name: "Cortes de Live e Podcast",
      summary: "Os melhores trechos com gancho forte, legenda por frase e corte cravado na onda.",
      bestFor: "Lives, podcasts e entrevistas longas que viram shorts",
    },
    en: {
      name: "Live & Podcast Cuts",
      summary: "The best stretches with a strong hook, phrase by phrase captions and cuts set on the waveform.",
      bestFor: "Lives, podcasts and long interviews turned into shorts",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("corte-live-viral"),
    skillSlug: "cortes-de-live",
    tags: ["Corte por onda", "Gancho", "Legenda por frase", "SFX"],
    techniques: {
      speedRamp: false,
      smooth: false,
      cameraMove: true,
      lettering: true,
      motionBlur: false,
      waveformCut: true,
    },
    defaults: VERTICAL,
    cameraPolicy: TALKING_HEAD,
  },
  {
    id: "edicao-3d-cinema",
    pt: {
      name: "Edição Premium 3D",
      summary: "Objetos 3D de vidro atrás da pessoa, câmera 3D e tipografia de cinema.",
      bestFor: "Anúncios, VSLs e vídeos de lançamento que precisam parecer caros",
    },
    en: {
      name: "3D Cinema Motion",
      summary: "Glass 3D objects behind the speaker, a 3D camera and cinema type.",
      bestFor: "Ads, VSLs and launch videos that must look expensive",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("edicao-3d-cinema"),
    skillSlug: "edicao-premium-3d",
    tags: ["Objetos 3D", "Câmera 3D", "Motion blur", "Modal GPU"],
    techniques: {
      speedRamp: true,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: true,
      waveformCut: false,
    },
    defaults: VERTICAL,
    cameraPolicy: TALKING_HEAD,
  },
  {
    id: "tela-dividida-motion",
    pt: {
      name: "Tela Dividida Motion",
      summary: "Gráficos animados em cima e a pessoa embaixo, com o recorte passando da emenda.",
      bestFor: "Explicações com dados, aulas curtas e comparações",
    },
    en: {
      name: "Split Screen Motion",
      summary: "Motion graphics on top and the speaker below, the cut-out crossing the seam.",
      bestFor: "Explainers with data, short lessons and comparisons",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("tela-dividida-motion"),
    skillSlug: "tela-dividida",
    tags: ["Tela dividida", "Recorte", "Motion gráfico", "Legenda"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: false,
      lettering: true,
      motionBlur: false,
      waveformCut: true,
    },
    defaults: VERTICAL,
    cameraPolicy: CALM,
  },
  {
    id: "motion-kinetic-type",
    pt: {
      name: "Motion Kinetic Type",
      summary: "Tipografia cinética palavra a palavra, cortes claro e escuro e speed ramp.",
      bestFor: "Manifestos, aberturas e explicações sem pessoa na tela",
    },
    en: {
      name: "Kinetic Type Motion",
      summary: "Word by word kinetic type, light and dark cuts and speed ramps.",
      bestFor: "Manifestos, openers and explainers with nobody on screen",
    },
    aspect: "16:9",
    durationPreviewSec: 8,
    previewUrl: preview("motion-kinetic-type"),
    skillSlug: "motion-premium-kinetic-type",
    tags: ["Kinetic type", "Speed ramp", "Smooth", "Motion blur"],
    techniques: {
      speedRamp: true,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: true,
      waveformCut: false,
    },
    defaults: WIDE,
    cameraPolicy: KINETIC,
  },
  {
    id: "editorial-papel",
    pt: {
      name: "Editorial Papel e Anotações",
      summary: "Textura de papel, recortes de foto e anotações à mão que se desenham na tela.",
      bestFor: "Histórias, notícias e conteúdo educativo com cara de revista",
    },
    en: {
      name: "Paper Editorial Motion",
      summary: "Paper texture, photo cut-outs and hand drawn notes that draw themselves.",
      bestFor: "Stories, news and educational content with a magazine feel",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("editorial-papel"),
    skillSlug: "motion-editorial-papel",
    tags: ["Textura papel", "Recortes", "Anotação à mão", "Ritmo"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: false,
      waveformCut: false,
    },
    defaults: VERTICAL,
    cameraPolicy: CALM,
  },
  {
    id: "promo-lancamento",
    pt: {
      name: "Filme de Lançamento",
      summary: "A interface real em perspectiva, varreduras de luz e speed ramp de cinema.",
      bestFor: "Lançamento de produto, app ou recurso novo",
    },
    en: {
      name: "Product Launch Film",
      summary: "The real interface in perspective, light sweeps and cinema speed ramps.",
      bestFor: "Launching a product, an app or a new feature",
    },
    aspect: "16:9",
    durationPreviewSec: 8,
    previewUrl: preview("promo-lancamento"),
    skillSlug: "filme-de-lancamento",
    tags: ["Speed ramp", "Interface real", "Cinema", "Sound design"],
    techniques: {
      speedRamp: true,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: true,
      waveformCut: false,
    },
    defaults: WIDE,
    cameraPolicy: PRODUCT,
  },
  {
    id: "depoimento-historia",
    pt: {
      name: "Depoimento e Documentário",
      summary: "Duas câmeras, cortes em J, cor de filme e um arco do começo ao fim.",
      bestFor: "Depoimentos de clientes, histórias e documentários curtos",
    },
    en: {
      name: "Testimonial & Doc",
      summary: "Two cameras, J-cuts, film color and an arc from start to end.",
      bestFor: "Client testimonials, stories and short documentaries",
    },
    aspect: "16:9",
    durationPreviewSec: 8,
    previewUrl: preview("depoimento-historia"),
    skillSlug: "depoimento-em-shorts",
    tags: ["Multi-câmera", "J-cut", "LUT", "Arco narrativo"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: false,
      lettering: true,
      motionBlur: false,
      waveformCut: true,
    },
    defaults: WIDE,
    cameraPolicy: CALM,
  },
  {
    id: "documentario-vlog",
    pt: {
      name: "Vlog e Opinião",
      summary: "Palavra gigante atrás do corpo, letras que se decifram e um mundo de papel com as provas.",
      bestFor: "Vlog de viagem, opinião e conversa andando na rua",
    },
    en: {
      name: "Vlog & Opinion",
      summary: "A giant word behind the body, letters that decode and a paper world for the proof.",
      bestFor: "Travel vlogs, opinion pieces and walk-and-talks",
    },
    aspect: "16:9",
    durationPreviewSec: 8,
    previewUrl: preview("documentario-vlog"),
    skillSlug: "documentario-e-vlog",
    tags: ["Palavra atrás do corpo", "Decode", "Recortes", "Rota no papel"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: false,
      waveformCut: true,
    },
    defaults: WIDE,
    cameraPolicy: TALKING_HEAD,
  },
  {
    id: "explicativa-3d",
    pt: {
      name: "Animação Explicativa 3D",
      summary: "Um personagem de massinha atua a narração, aperta, pula e mexe na cena.",
      bestFor: "Explicar um assunto sem ninguém precisar gravar",
    },
    en: {
      name: "3D Explainer",
      summary: "A clay character acts out the narration, presses, jumps and plays with the scene.",
      bestFor: "Explaining a subject with nobody on camera",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("explicativa-3d"),
    skillSlug: "animacao-explicativa",
    tags: ["Personagem 3D", "Massinha", "Narração", "Câmera viva"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: true,
      waveformCut: false,
    },
    defaults: VERTICAL,
    cameraPolicy: PRODUCT,
  },
  {
    id: "tour-de-imovel",
    pt: {
      name: "Filme de Imóvel",
      summary: "Do desenho ao filme: passeio de câmera pela casa com palavras presas às paredes.",
      bestFor: "Imobiliárias, arquitetos e casas que ainda estão no render",
    },
    en: {
      name: "Property Film",
      summary: "From drawing to film: the camera walks through the house, words fixed to its walls.",
      bestFor: "Real estate, architects and homes that are still renders",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("tour-de-imovel"),
    skillSlug: "reels-de-imovel-por-renders",
    tags: ["Do render ao filme", "Texto na parede", "Cinema", "Foley"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: false,
      waveformCut: false,
    },
    defaults: VERTICAL,
    cameraPolicy: PRODUCT,
  },
  {
    id: "cena-criada-ia",
    pt: {
      name: "Cena Criada por IA",
      summary: "O storyboard a lápis vira filme, plano por plano, com a câmera já desenhada.",
      bestFor: "Cenas que não dá para gravar e filmes de marca",
    },
    en: {
      name: "AI-Made Scene",
      summary: "A pencil storyboard becomes film, shot by shot, with the camera already drawn.",
      bestFor: "Scenes you can't shoot and brand films",
    },
    aspect: "9:16",
    durationPreviewSec: 8,
    previewUrl: preview("cena-criada-ia"),
    skillSlug: "direcao-de-cena-ia",
    tags: ["Storyboard", "Direção de cena", "Plano a plano", "Cinema"],
    techniques: {
      speedRamp: false,
      smooth: true,
      cameraMove: true,
      lettering: true,
      motionBlur: false,
      waveformCut: false,
    },
    defaults: VERTICAL,
    cameraPolicy: PRODUCT,
  },
];

export interface VideoTemplateView {
  id: string;
  name: string;
  summary: string;
  bestFor: string;
  aspect: VideoTemplateAspect;
  durationPreviewSec: number;
  previewUrl: string;
  skillSlug: string;
  tags: string[];
}

const localeOf = (locale: string | undefined): VideoTemplateLocale =>
  locale?.toLowerCase().startsWith("en") ? "en" : "pt";

const viewOf = (t: VideoTemplate, locale: VideoTemplateLocale): VideoTemplateView => ({
  id: t.id,
  ...t[locale],
  aspect: t.aspect,
  durationPreviewSec: t.durationPreviewSec,
  previewUrl: t.previewUrl,
  skillSlug: t.skillSlug,
  tags: [...t.tags],
});

/** Every style in one language: Portuguese unless English is asked for. */
export function listVideoTemplates(locale?: string): VideoTemplateView[] {
  const lang = localeOf(locale);
  return VIDEO_TEMPLATES.map((t) => viewOf(t, lang));
}

export const PRESENT_VIDEO_TEMPLATES_TOOL = "present_video_templates";

const TITLE: Record<VideoTemplateLocale, string> = { pt: "Estilos de edição", en: "Editing styles" };
const PROMPT: Record<VideoTemplateLocale, string> = {
  pt: "Qual tipo de edição combina com o seu vídeo? Se preferir, eu escolho.",
  en: "Which kind of edit fits your video? I can choose for you.",
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

const SHAPE: Record<VideoTemplateLocale, Record<VideoTemplateAspect, string>> = {
  pt: { "9:16": "Vertical", "16:9": "Horizontal" },
  en: { "9:16": "Vertical", "16:9": "Horizontal" },
};

/**
 * The block a card of styles is: what the person reads, the styles and the agent's pick. More styles than one card
 * takes (`BLOCK_LIMITS.videoTemplates`, which phones already installed refuse past) come as one card per shape, the
 * recommended style's first.
 */
export function videoTemplatesSpec(input: {
  templateIds?: readonly string[];
  recommended?: string;
  prompt?: string;
  allowReference?: boolean;
  locale?: string;
}): BlockSpec {
  const lang = localeOf(input.locale);
  const known = new Map(VIDEO_TEMPLATES.map((t) => [t.id, t]));
  const asked = (input.templateIds ?? []).filter((id, i, all) => all.indexOf(id) === i);
  const unknown = asked.filter((id) => !known.has(id));
  if (unknown.length > 0)
    throw new Error(`unknown template_ids: ${unknown.join(", ")} (known: ${[...known.keys()].join(", ")})`);
  const chosen = asked.length > 0 ? asked.map((id) => known.get(id) as VideoTemplate) : [...VIDEO_TEMPLATES];
  if (input.recommended && !chosen.some((t) => t.id === input.recommended))
    throw new Error(`recommended must be one of the templates shown: ${chosen.map((t) => t.id).join(", ")}`);
  const items = (some: readonly VideoTemplate[]) =>
    some.map((t) => ({
      id: t.id,
      name: t[lang].name,
      summary: t[lang].summary,
      aspect: t.aspect,
      previewUrl: t.previewUrl,
      tags: [...t.tags],
    }));
  const first: Extract<BlockPart, { type: "video_templates" }> = {
    type: "video_templates",
    prompt: input.prompt?.trim() || PROMPT[lang],
    ...(input.recommended ? { recommended: input.recommended } : {}),
    ...(input.allowReference === false ? { allowReference: false } : {}),
    items: items(chosen),
  };
  if (chosen.length <= BLOCK_LIMITS.videoTemplates) return { parts: [first] };
  const lead = (chosen.find((t) => t.id === input.recommended) ?? (chosen[0] as VideoTemplate)).aspect;
  const other: VideoTemplateAspect = lead === "9:16" ? "16:9" : "9:16";
  return {
    parts: [
      { ...first, label: SHAPE[lang][lead], items: items(chosen.filter((t) => t.aspect === lead)) },
      {
        type: "video_templates",
        label: SHAPE[lang][other],
        allowReference: false,
        continues: true,
        items: items(chosen.filter((t) => t.aspect === other)),
      },
    ],
  };
}

const failed = (error: unknown): ToolOutput => ({
  content: `Failed: ${error instanceof Error ? error.message : String(error)}`,
  isError: true,
});

/** The house's video editor: the styles are its first answer to an edit, so it never has to search for the tool. */
async function editsVideo(ctx: ToolContext) {
  const agent = await onceInListing(`agent:${ctx.orgId}:${ctx.agentId}`, () =>
    getAgentCached(ctx.db as Database, ctx.orgId, ctx.agentId),
  );
  return agent?.houseTemplate === "sony";
}

/**
 * `present_video_templates`: the styles as a live block under the agent's reply, the same way `show_block` puts one
 * there (`data.artifact`). No scope, like `show_block`: it only speaks in the agent's own conversation. Without the
 * artifacts' deps (a surface with no Drive) it offers nothing.
 */
export function createVideoTemplateToolSource(deps: ArtifactDeps | null): ToolSource {
  const ids = VIDEO_TEMPLATES.map((t) => t.id);
  const present: ToolDefinition = {
    name: PRESENT_VIDEO_TEMPLATES_TOOL,
    description:
      "Show the editing styles a video can be made in, as cards with a moving preview each, so the person can pick one before you edit. Use it on the first reply whenever someone sends a video or asks for an edit and hasn't named a style or sent a reference, always with the one you recommend. Picking is optional: their pick, that you should choose, or that they'll send a reference video reaches you as their next message. End your turn after it. If they say to go ahead or not to ask, don't show it again: edit in the style you recommend.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        template_ids: {
          type: "array",
          items: { type: "string", enum: ids },
          minItems: 1,
          maxItems: ids.length,
          description: "Which styles to show, in order. Leave out to show every one.",
        },
        recommended: { type: "string", enum: ids, description: "The style you recommend for this video" },
        prompt: {
          type: "string",
          maxLength: 400,
          description: "One short line over the cards, in the person's language",
        },
        allow_reference: {
          type: "boolean",
          description: "Offer to send a reference video instead (default true)",
        },
        locale: { type: "string", enum: ["pt", "en"], description: "The person's language (default pt)" },
      },
      additionalProperties: false,
    },
    describe: () => ({ title: "Show editing styles" }),
    async execute(input, ctx) {
      if (!deps) return failed(new Error("styles can't be shown here"));
      try {
        const lang = localeOf(str(input.locale));
        const spec = videoTemplatesSpec({
          templateIds: Array.isArray(input.template_ids) ? input.template_ids.map(String) : undefined,
          recommended: str(input.recommended) || undefined,
          prompt: str(input.prompt) || undefined,
          allowReference: input.allow_reference !== false,
          locale: lang,
        });
        const place = await personCardPlace(deps.db, ctx);
        const actor = {
          type: "agent" as const,
          agentId: ctx.agentId,
          channelId: place.channelId,
          threadId: place.threadId,
          runId: ctx.runId,
        };
        const content: Extract<ArtifactContent, { kind: "block" }> = { kind: "block", spec };
        const a = await createConversationArtifact(deps, actor, ctx.orgId, { title: TITLE[lang], content });
        return {
          content: `Showing the editing styles under your reply (block_id ${a.id}). It appears there by itself: write one short line around it, don't list the styles again, and end your turn. The person's pick reaches you as their next message.`,
          data: { artifact: { id: a.id, version: a.version, title: a.title } },
        };
      } catch (error) {
        return failed(error);
      }
    },
  };
  return {
    name: "video-templates",
    async tools(ctx, listing) {
      if (!deps) return [];
      const names = listing?.queries ? listing.exactSearch?.names : listing?.names;
      if (names && !names.includes(PRESENT_VIDEO_TEMPLATES_TOOL)) {
        if (listing?.exactSearch) listing.exactSearch.deferred = true;
        else if (listing) listing.deferred = true;
        return [];
      }
      return [(await editsVideo(ctx)) ? { ...present, upFront: true } : present];
    },
  };
}
