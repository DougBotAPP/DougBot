/**
 * Text to speech: an agent's words as a recording it sends (docs/adr/doug-0004-whatsapp-bridge.md, addendum
 * 2026-11-15, its voice notes on WhatsApp). Optional: with no key the agent writes. ElevenLabs today, behind this
 * interface; the key stays on the server.
 */

export type VoiceGender = "male" | "female";
/** How a recommended voice sounds, a word the apps say in the reader's language. */
export type VoiceTone = "natural" | "calm" | "clear" | "lively" | "confident";

export interface VoiceOutOption {
  id: string;
  name: string;
  /** What the provider says of it (accent, gender, age, use), for the list. */
  labels: string[];
  /** Where it stands in the list: picked by us, the account's own (cloned or designed there), or the rest. */
  group: "recommended" | "own" | "other";
  gender?: VoiceGender;
  /** The language it was made in ("pt"), when the provider says. */
  language?: string;
  tone?: VoiceTone;
}

export interface VoiceOut {
  readonly id: "elevenlabs";
  /** The voices there are: the recommended ones first, then the account's own (cloned, designed), then the rest. */
  voices(): Promise<VoiceOutOption[]>;
  /** The voice of whoever picked none: a natural Brazilian one, a woman's for an agent with a feminine name. */
  defaultVoice(gender: VoiceGender): Promise<string>;
  /**
   * `text` in `voice`, as an MP3, on `model` (default `VOICE_OUT_MODEL`). `orgId`: the workspace it is for, which a
   * voice paid by its Doug Wallet needs (docs/adr/doug-0135-doug-wallet.md §8.6); a key's own voice ignores it.
   */
  speak(input: {
    voice: string;
    text: string;
    model?: VoiceOutModel;
    orgId?: string;
  }): Promise<{ bytes: Uint8Array; mimeType: string }>;
  /** Whether it speaks for `orgId` now: absent, always (a key of the server's own). */
  availableFor?(orgId: string): Promise<boolean>;
  /**
   * `text` in `voice` as an MP3 that arrives while it is made (a voice call, docs/adr/doug-0006-live-voice.md §11): the
   * fast model, so the first sound comes in a fraction of a second. `signal` stops it (and what is still to be made).
   */
  stream(input: { voice: string; text: string; signal?: AbortSignal }): Promise<ReadableStream<Uint8Array>>;
  /** A short sample of the voice, as the provider keeps it; null when it keeps none. `orgId`: as in `speak`. */
  preview(voice: string, orgId?: string): Promise<{ bytes: Uint8Array; mimeType: string } | null>;
}

export class VoiceOutError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "VoiceOutError";
  }
}

/**
 * The voices we recommend for a voice note: Brazilian, recorded from people talking rather than announcing, at
 * ElevenLabs' plain price (its library has voices that cost three times as much). The first of each gender is the
 * default. They are the library's, public to any account, so they are what Doug Wallet's voice offers and what the
 * relay speaks in: never a voice of the relay's own account (docs/adr/doug-0135-doug-wallet.md §8.6).
 */
export const RECOMMENDED_VOICES = [
  { id: "nLSNxtDmAgEDCV5VA6oz", name: "Bruno", gender: "male", tone: "natural" },
  { id: "ORgG8rwdAiMYRug8RJwR", name: "Ana Alice", gender: "female", tone: "natural" },
  { id: "oKjhFXrxXZ8tn8QugsEI", name: "Andhy", gender: "male", tone: "calm" },
  { id: "sXSV9RZ095VZyL64w3ap", name: "Alexa", gender: "female", tone: "calm" },
  { id: "xHUwLsLfyqiYOIVTzLRW", name: "Adryan", gender: "male", tone: "clear" },
  { id: "4NRXT5DGqWzIcL6iVqtF", name: "Carolina", gender: "female", tone: "lively" },
  { id: "mPDAoQyGzxBSkE0OAOKw", name: "Carla", gender: "female", tone: "confident" },
] as const satisfies readonly { id: string; name: string; gender: VoiceGender; tone: VoiceTone }[];
const recommendedOf = (id: unknown) => RECOMMENDED_VOICES.find((v) => v.id === id);
export const isRecommendedVoice = (id: unknown) => recommendedOf(id) !== undefined;
/** The recommended voices as a list offers them. */
export const recommendedVoices = (): VoiceOutOption[] =>
  RECOMMENDED_VOICES.map((v) => ({ ...v, labels: [], group: "recommended", language: "pt" }));

/** The voice of a number that picked none: a man's, and a woman's for an agent with a feminine name. */
export const DEFAULT_VOICE_OUT: string = RECOMMENDED_VOICES[0].id;
export const DEFAULT_VOICE_OUT_FEMALE: string = RECOMMENDED_VOICES[1].id;
export const defaultVoiceFor = (gender: VoiceGender) =>
  gender === "female" ? DEFAULT_VOICE_OUT_FEMALE : DEFAULT_VOICE_OUT;
/**
 * ElevenLabs' premade voices every account has (American, so Portuguese comes out with an accent): spoken in only by an
 * account with no Brazilian voice. The first was everyone's default until 2026-12-16, and is what an installation not
 * updated yet still asks the relay for.
 */
export const PREMADE_VOICE_OUT = { male: "pNInz6obpgDQGcFmaJgB", female: "EXAVITQu4vr4xnSDxMaL" } as const;
/** A voice id as ElevenLabs makes them. */
export const isVoiceOutId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9]{10,40}$/.test(v);
/** The longest text spoken at once: a voice note is a few sentences, never a document read out. */
export const VOICE_OUT_MAX_CHARS = 1200;

const BASE = "https://api.elevenlabs.io";
/** ElevenLabs' low-latency model (Portuguese among its languages): what a call speaks with. */
export const VOICE_OUT_FAST_MODEL = "eleven_flash_v2_5";
/** The model a voice note is made with: ElevenLabs' most natural one, with a person's pauses and intonation. */
export const VOICE_OUT_MODEL = "eleven_v4";
/** The one before it, at the same price: for an account or a voice `VOICE_OUT_MODEL` refuses. */
export const VOICE_OUT_BACKUP_MODEL = "eleven_multilingual_v2";
/** The models this adapter uses, and nothing else. */
export const VOICE_OUT_MODELS = [VOICE_OUT_MODEL, VOICE_OUT_BACKUP_MODEL, VOICE_OUT_FAST_MODEL] as const;
export type VoiceOutModel = (typeof VOICE_OUT_MODELS)[number];
export const isVoiceOutModel = (v: unknown): v is VoiceOutModel =>
  typeof v === "string" && (VOICE_OUT_MODELS as readonly string[]).includes(v);
/**
 * What ElevenLabs charges per character, in nano-USD, by model: its API price list (elevenlabs.io/pricing/api, read
 * 2026-12-04) gives Multilingual v2 US$ 0.10 and Flash v2.5 US$ 0.05 per 1,000 characters on some of its pages and
 * US$ 0.08 and US$ 0.04 on others; the higher is kept, so a wallet never pays less than the call cost. v4 costs what
 * Multilingual v2 does (its `character_cost_multiplier` is 1 in `GET /v1/models`, read 2026-12-16).
 */
export const VOICE_OUT_NANO_USD_PER_CHAR: Record<VoiceOutModel, number> = {
  [VOICE_OUT_MODEL]: 100_000,
  [VOICE_OUT_BACKUP_MODEL]: 100_000,
  [VOICE_OUT_FAST_MODEL]: 50_000,
};
const TIMEOUT_MS = 60_000;
const PREVIEW_TTL_MS = 24 * 60 * 60_000;
const PREVIEW_MAX_ENTRIES = 32;
const PREVIEW_MAX_BYTES = 32 * 1024 * 1024;

export function createElevenLabsVoiceOut(apiKey: string, options: { fetch?: typeof fetch } = {}): VoiceOut {
  const http = options.fetch ?? fetch;
  const call = async (path: string, init: RequestInit = {}) => {
    let res: Response;
    try {
      res = await http(`${BASE}${path}`, {
        ...init,
        headers: { "xi-api-key": apiKey, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new VoiceOutError(0, `ElevenLabs didn't answer: ${String(error)}`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new VoiceOutError(res.status, `ElevenLabs refused (${res.status})${detail ? `: ${detail}` : ""}`);
    }
    return res;
  };
  type Listed = {
    voice_id?: unknown;
    name?: unknown;
    labels?: unknown;
    preview_url?: unknown;
    category?: unknown;
    is_owner?: unknown;
    sharing?: { rate?: unknown } | null;
  };
  let listed: { at: number; voices: Listed[] } | null = null;
  let listInflight: Promise<Listed[]> | null = null;
  const list = async () => {
    if (listed && Date.now() - listed.at < 10 * 60_000) return listed.voices;
    if (listInflight) return listInflight;
    listInflight = (async () => {
      const answer = await call("/v1/voices").catch((error: unknown) => {
        // Who may speak in which voice is read from this list: a slip of the provider's keeps the last one.
        if (listed) return null;
        throw error;
      });
      if (!answer && listed) return listed.voices;
      const body = (await answer?.json().catch(() => null)) as { voices?: unknown } | null;
      const voices = Array.isArray(body?.voices) ? (body.voices as Listed[]) : [];
      listed = { at: Date.now(), voices };
      return voices;
    })().finally(() => {
      listInflight = null;
    });
    return listInflight;
  };
  const previews = new Map<string, { at: number; sample: { bytes: Uint8Array; mimeType: string } }>();
  let previewBytes = 0;
  const previewInflight = new Map<string, Promise<{ bytes: Uint8Array; mimeType: string } | null>>();
  const optionOf = (v: Listed): VoiceOutOption | null => {
    if (!isVoiceOutId(v.voice_id) || typeof v.name !== "string") return null;
    const known = recommendedOf(v.voice_id);
    if (known) return { ...known, labels: [], group: "recommended", language: "pt" };
    const said = v.labels && typeof v.labels === "object" ? (v.labels as Record<string, unknown>) : {};
    const labels = Object.values(said).filter((l): l is string => typeof l === "string");
    const own = v.is_owner === true || v.category === "cloned" || v.category === "generated";
    return {
      id: v.voice_id,
      name: v.name.slice(0, 80),
      labels: labels.slice(0, 5),
      group: own ? "own" : "other",
      ...(said.gender === "male" || said.gender === "female" ? { gender: said.gender } : {}),
      ...(typeof said.language === "string" && said.language ? { language: said.language.slice(0, 8) } : {}),
    };
  };
  return {
    id: "elevenlabs",
    async voices() {
      const listed = (await list()).flatMap((v) => optionOf(v) ?? []);
      const at = (o: VoiceOutOption) =>
        o.group === "recommended" ? RECOMMENDED_VOICES.findIndex((v) => v.id === o.id) : o.group === "own" ? 100 : 200;
      return listed.sort((a, b) => at(a) - at(b));
    },
    async defaultVoice(gender) {
      // A list that doesn't come leaves the recommended one, which the account may well have.
      const voices = await list().catch(() => null);
      if (!voices) return defaultVoiceFor(gender);
      const has = (id: string) => voices.some((v) => v.voice_id === id);
      const picked = RECOMMENDED_VOICES.find((v) => v.gender === gender && has(v.id));
      if (picked) return picked.id;
      // A key of one's own with none of them: a Portuguese voice of the account's, never a person's cloned one nor
      // one that costs more than the plain price.
      const spoken = voices.find((v) => {
        const o = optionOf(v);
        const rate = typeof v.sharing?.rate === "number" ? v.sharing.rate : 1;
        return o?.group === "other" && o.gender === gender && o.language === "pt" && rate <= 1;
      });
      return isVoiceOutId(spoken?.voice_id) ? spoken.voice_id : PREMADE_VOICE_OUT[gender];
    },
    async speak({ voice, text, model }) {
      if (!isVoiceOutId(voice)) throw new VoiceOutError(400, "Not a voice");
      if (model !== undefined && !isVoiceOutModel(model)) throw new VoiceOutError(400, "Not a model");
      const say = (modelId: VoiceOutModel) =>
        call(`/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({ text: text.slice(0, VOICE_OUT_MAX_CHARS), model_id: modelId }),
        });
      const asked = model ?? VOICE_OUT_MODEL;
      const res = await say(asked).catch((error) => {
        // The newest model isn't every account's nor every voice's: the one before it says the same words.
        const refused = error instanceof VoiceOutError && [400, 403, 422].includes(error.status);
        if (asked !== VOICE_OUT_MODEL || !refused) throw error;
        return say(VOICE_OUT_BACKUP_MODEL);
      });
      return { bytes: new Uint8Array(await res.arrayBuffer()), mimeType: "audio/mpeg" };
    },
    async stream({ voice, text, signal }) {
      if (!isVoiceOutId(voice)) throw new VoiceOutError(400, "Not a voice");
      let res: Response;
      try {
        res = await http(`${BASE}/v1/text-to-speech/${voice}/stream?output_format=mp3_44100_64`, {
          method: "POST",
          headers: { "xi-api-key": apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({ text: text.slice(0, VOICE_OUT_MAX_CHARS), model_id: VOICE_OUT_FAST_MODEL }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        throw new VoiceOutError(0, `ElevenLabs didn't answer: ${String(error)}`);
      }
      if (!res.ok || !res.body) {
        const detail = (await res.text().catch(() => "")).slice(0, 300);
        throw new VoiceOutError(res.status, `ElevenLabs refused (${res.status})${detail ? `: ${detail}` : ""}`);
      }
      return res.body;
    },
    async preview(voice) {
      const cached = previews.get(voice);
      if (cached) {
        if (Date.now() - cached.at < PREVIEW_TTL_MS) {
          previews.delete(voice);
          previews.set(voice, cached);
          return cached.sample;
        }
        previews.delete(voice);
        previewBytes -= cached.sample.bytes.byteLength;
      }
      const pending = previewInflight.get(voice);
      if (pending) return pending;
      const load = (async () => {
        const found = (await list()).find((v) => v.voice_id === voice);
        const url = typeof found?.preview_url === "string" ? found.preview_url : "";
        // Only the provider's own storage, over HTTPS: the address comes from its answer, never from a person.
        let address: URL;
        try {
          address = new URL(url);
        } catch {
          return null;
        }
        const host = address.hostname;
        if (address.protocol !== "https:" || !(host.endsWith(".googleapis.com") || host.endsWith("elevenlabs.io"))) {
          return null;
        }
        const res = await http(address, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(
          () => null,
        );
        if (!res?.ok) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (!(bytes.byteLength > 0 && bytes.byteLength < 5_000_000)) return null;
        const sample = { bytes, mimeType: "audio/mpeg" };
        const prev = previews.get(voice);
        if (prev) {
          previews.delete(voice);
          previewBytes -= prev.sample.bytes.byteLength;
        }
        previews.set(voice, { at: Date.now(), sample });
        previewBytes += bytes.byteLength;
        for (const [key, entry] of previews) {
          if (previews.size <= PREVIEW_MAX_ENTRIES && previewBytes <= PREVIEW_MAX_BYTES) break;
          previews.delete(key);
          previewBytes -= entry.sample.bytes.byteLength;
        }
        return sample;
      })().finally(() => {
        previewInflight.delete(voice);
      });
      previewInflight.set(voice, load);
      return load;
    },
  };
}

/** A fake for tests: it says what it was asked, and keeps it. */
export function createFakeVoiceOut(): VoiceOut & {
  spoken: { voice: string; text: string; model?: VoiceOutModel; orgId?: string }[];
} {
  const spoken: { voice: string; text: string; model?: VoiceOutModel; orgId?: string }[] = [];
  return {
    id: "elevenlabs",
    spoken,
    async voices() {
      return recommendedVoices();
    },
    async defaultVoice(gender) {
      return defaultVoiceFor(gender);
    },
    async speak(input) {
      spoken.push(input);
      return { bytes: new TextEncoder().encode(`mp3:${input.text}`), mimeType: "audio/mpeg" };
    },
    async stream(input) {
      spoken.push({ voice: input.voice, text: input.text });
      const bytes = new TextEncoder().encode(`mp3:${input.text}`);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
    async preview() {
      return { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" };
    },
  };
}
