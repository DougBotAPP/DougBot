import { createHash, randomUUID } from "node:crypto";
import {
  createGptLiveVoice,
  DEFAULT_VOICE_OUT,
  GPT_LIVE_DEFAULT_MODEL,
  GPT_LIVE_SAMPLE_RATE,
  type GptLiveVoice,
  isGptLiveVoiceId,
  isRecommendedVoice,
  isVoiceOutId,
  type KeyWrapper,
  MEETING_MEDIA_DEFAULTS,
  VOICE_OUT_FAST_MODEL,
  VOICE_OUT_MAX_CHARS,
  VOICE_OUT_MODEL,
  VOICE_OUT_NANO_USD_PER_CHAR,
  type VoiceOut,
  VoiceOutError,
  type WalletRelayClient,
  WalletRelayError,
} from "@dougbot/adapters";
import { and, asc, type Database, eq, inArray, isNull, lt, ne, or, schema, sql } from "@dougbot/db";
import { LIVE_VOICE_NANO_USD_PER_SECOND } from "@dougbot/providers/live-voice";
import { clipWhole } from "@dougbot/ui/clip";
import { recordAudit } from "./audit";
import { decryptCredential, defaultCredentials, providerKeyOf } from "./credentials";
import { openSecret } from "./crypto";
import { checkGuardrailDlp, checkGuardrailPause } from "./guardrails";
import {
  isBackpressure,
  isStale,
  type MeetingMediaLink,
  type MeetingMediaRefusal,
  type MeetingSessionRow,
  type MeetingStopDeps,
  mediaLinkOf,
  mediaRefusal,
  nowOf,
  pause,
  readMeetingSession,
  refreshMeetingLive,
  renewedSession,
} from "./meeting-live";
import { pcmChunks, toMeetingPcm } from "./meeting-media";
import type { MeetingDeps } from "./meetings";

const { liveVoiceKeys, meetingTurns, meetingUtterances, meetingUsage, providerCredentials } = schema;

/** Resolved GPT-Live 1.2 access for one workspace: BYOK (free of wallet credits) or Cloud house key (metered). */
export interface MeetingGptLiveAccess {
  voice: GptLiveVoice;
  paidBy: "own" | "wallet";
  /** Atomic wallet credit reservation before opening OpenAI when `paidBy === "wallet"`. Returns holdId or null if short. */
  hold?: (input: { utteranceId: string; maxCostNanoUsd: number }) => Promise<string | null>;
  /** Releases a reservation made by `hold` in `finally`. */
  release?: (holdId: string) => Promise<void>;
  /** Billed once per utterance when `paidBy === "wallet"` and real audio was generated. */
  charge?: (input: { utteranceId: string; costNanoUsd: number }) => Promise<void>;
}

/** Per-workspace GPT-Live 1.2 voice resolver shared across Cloud (Doug Wallet) and Self-Host (BYOK / relay / env). */
export interface MeetingGptLiveResolver {
  forOrg(orgId: string): Promise<MeetingGptLiveAccess | null>;
  availableFor(orgId: string): Promise<boolean>;
  paidByFor(orgId: string): Promise<"own" | "wallet" | "none">;
  closeSession(sessionId: string): void;
  closeAll(): void;
}

export interface MeetingGptLiveRelayDeps {
  ready(orgId: string): Promise<"ready" | "off" | "empty" | "unserved" | "unavailable">;
  forget(orgId: string): void;
  client: Pick<WalletRelayClient, "request">;
}

export interface MeetingGptLiveResolverDeps {
  db: Database;
  keyWrappers: KeyWrapper[];
  /** Server-level OpenAI key (`LIVE_VOICE_OPENAI_KEY`). On Cloud (`wallet` set), gated and billed to Doug Wallet. */
  houseApiKey?: string | null;
  /** Cloud Doug Wallet gate, atomic hold & meter; absent on Self-Host where `houseApiKey` belongs to the installation. */
  wallet?: {
    ready(orgId: string, service: "gpt-live"): Promise<"ready" | "off" | "empty" | "unserved" | "unavailable">;
    hold?: (input: {
      id: string;
      orgId: string;
      costNanoUsd: number;
      ttlMs: number;
    }) => Promise<"held" | "short" | "unknown">;
    release?: (id: string) => Promise<void>;
    charge(input: { orgId: string; costNanoUsd: number; key: string }): Promise<void>;
  } | null;
  /** Self-Host Doug Wallet relay client: streams GPT-Live 1.2 through DougBot's relay paid by the workspace's wallet. */
  relay?: MeetingGptLiveRelayDeps | null;
  /** Owner's saved OpenAI speech key (`speech.openaiKey`); null on Agentes Cloud (`envOnly`). */
  sharedOpenAiKey?: () => Promise<{ key: string; hint: string } | null>;
  /** Override for tests; defaults to `createGptLiveVoice`. */
  createVoice?: (apiKey: string, opts?: { idleCloseMs?: number }) => GptLiveVoice;
  log?: MeetingDeps["log"];
}

const BYOK_POOL_MAX = 32;
const HOUSE_IDLE_CLOSE_MS = 2_500;
const DIRECT_HOLD_TTL_MS = 2 * 60_000;
const LIVE_VOICE_KEY_AAD = (orgId: string) => `live-voice-key|${orgId}`;

/** Retries a wallet charge once on transient error with the same idempotent key, logging on final failure. */
async function chargeWithRetry(
  fn: () => Promise<void>,
  log: MeetingDeps["log"] | undefined,
  meta: Record<string, unknown>,
): Promise<void> {
  try {
    await fn();
  } catch (firstErr) {
    await Bun.sleep(250);
    try {
      await fn();
    } catch (secondErr) {
      log?.warn("meeting wallet charge failed after retry", {
        ...meta,
        firstError: String(firstErr),
        error: String(secondErr),
      });
    }
  }
}

/**
 * Streams GPT-Live 1.2 24 kHz mono PCM16LE from DougBot's wallet relay (`POST speech/gpt-live`) for Self-Host
 * workspaces without their own OpenAI API key, billed directly to their Doug Wallet on the relay side.
 */
export function createRelayGptLiveVoice(relay: MeetingGptLiveRelayDeps, orgId: string): GptLiveVoice {
  return {
    id: "gpt-live",
    model: GPT_LIVE_DEFAULT_MODEL,
    async *speakStream(input) {
      if (input.signal?.aborted) return;
      const res = await relay.client.request("speech/gpt-live", {
        method: "POST",
        org: orgId,
        body: JSON.stringify({
          text: input.text.slice(0, VOICE_OUT_MAX_CHARS),
          ...(input.voice ? { voice: input.voice } : {}),
          ...(input.language ? { language: input.language } : {}),
          ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
        }),
        headers: { accept: "application/octet-stream" },
        timeoutMs: 60_000,
        signal: input.signal,
      });
      if (!res.ok) {
        const refusal = await WalletRelayError.from(res);
        if (res.status === 402) relay.forget(orgId);
        throw new Error(`Doug Wallet GPT-Live relay refused (${res.status} ${refusal.code})`);
      }
      if (!res.body) throw new Error("Doug Wallet GPT-Live relay returned an empty stream");
      const reader = res.body.getReader();
      let eof = false;
      const onAbort = () => {
        void reader.cancel().catch(() => {});
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        for (;;) {
          if (input.signal?.aborted) break;
          const { done, value } = await reader.read();
          if (done) {
            eof = true;
            break;
          }
          if (value && value.byteLength > 0) yield value;
        }
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
        if (!eof) await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
    async speakPcm(input) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of this.speakStream(input)) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      const pcm = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        pcm.set(c, offset);
        offset += c.byteLength;
      }
      const durationMs = Math.round((total / (GPT_LIVE_SAMPLE_RATE * 2)) * 1000);
      return {
        pcm,
        model: GPT_LIVE_DEFAULT_MODEL,
        voice: input.voice ?? (input.language === "en" ? "cedar" : "tempo"),
        durationMs,
      };
    },
    closeSession() {},
    closeAll() {},
  };
}

/**
 * Resolves GPT-Live 1.2 voice access for any deployment (Cloud or Self-Host):
 * 1. Workspace's own OpenAI key (`live_voice_keys` -> owner's `speech.openaiKey` -> org's OpenAI `provider_credentials`).
 *    Uses an isolated per-(org, key) connection pool with zero Doug Wallet billing. If a configured own key cannot be
 *    decrypted, refuses instead of silently falling back to paid Doug Wallet speech.
 * 2. Server's `LIVE_VOICE_OPENAI_KEY`:
 *    - On Cloud (`wallet` present): requires `wallet.ready(orgId, "gpt-live") === "ready"`, places an atomic hold
 *      before opening OpenAI, uses short idle timeout, and bills spoken/open seconds to Doug Wallet.
 *    - On Self-Host (`!wallet`): usable directly by workspaces on this installation with no wallet required.
 * 3. Self-Host without own key (`relay` present): streams GPT-Live 1.2 through DougBot's wallet relay, billed to the
 *    workspace's Doug Wallet (`paidBy: "wallet"`).
 */
export function createMeetingGptLiveResolver(deps: MeetingGptLiveResolverDeps): MeetingGptLiveResolver {
  const makeVoice =
    deps.createVoice ?? ((apiKey: string, opts?: { idleCloseMs?: number }) => createGptLiveVoice(apiKey, opts));
  const byokPool = new Map<string, GptLiveVoice>();
  let houseVoice: GptLiveVoice | null = null;

  const getHouseVoice = () => {
    if (!deps.houseApiKey) return null;
    // Cloud house key closes quickly (2.5 s) after a turn so idle WebSocket time never leaks unbilled credits.
    houseVoice ??= makeVoice(deps.houseApiKey, deps.wallet ? { idleCloseMs: HOUSE_IDLE_CLOSE_MS } : undefined);
    return houseVoice;
  };

  const getByokVoice = (orgId: string, apiKey: string): GptLiveVoice => {
    const hash = createHash("sha256").update(`${orgId}\0${apiKey}`).digest("hex");
    const existing = byokPool.get(hash);
    if (existing) {
      // Refresh LRU position.
      byokPool.delete(hash);
      byokPool.set(hash, existing);
      return existing;
    }
    if (byokPool.size >= BYOK_POOL_MAX) {
      // Evict an idle entry first so we never sever an active call's socket while another org is idle.
      let victim: string | undefined;
      for (const [k, v] of byokPool) {
        if (!v.hasActive?.()) {
          victim = k;
          break;
        }
      }
      victim ??= byokPool.keys().next().value;
      if (victim !== undefined) {
        byokPool.get(victim)?.closeAll();
        byokPool.delete(victim);
      }
    }
    const created = makeVoice(apiKey);
    byokPool.set(hash, created);
    return created;
  };

  type OwnKeyState = { status: "ready"; key: string } | { status: "broken" } | { status: "absent" };

  async function resolveOwnOpenAiKey(orgId: string): Promise<OwnKeyState> {
    const [lvRow] = await deps.db.select().from(liveVoiceKeys).where(eq(liveVoiceKeys.orgId, orgId));
    if (lvRow) {
      const decrypted = await openSecret(deps.keyWrappers, lvRow, LIVE_VOICE_KEY_AAD(orgId)).catch(() => null);
      if (decrypted) return { status: "ready", key: decrypted };
      deps.log?.warn("live_voice_keys row could not be decrypted; refusing silent fallback to wallet", { orgId });
      return { status: "broken" };
    }
    const shared = await deps.sharedOpenAiKey?.().catch(() => null);
    if (shared?.key) return { status: "ready", key: shared.key };
    const [rows, defaults] = await Promise.all([
      deps.db
        .select({
          id: providerCredentials.id,
          provider: providerCredentials.provider,
          revokedAt: providerCredentials.revokedAt,
        })
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.orgId, orgId),
            eq(providerCredentials.provider, "openai"),
            isNull(providerCredentials.revokedAt),
          ),
        )
        .orderBy(asc(providerCredentials.createdAt)),
      defaultCredentials(deps.db, orgId),
    ]);
    const picked = providerKeyOf(rows, defaults, "openai");
    if (!picked) return { status: "absent" };
    const cred = await decryptCredential(deps.db, deps.keyWrappers, orgId, picked.id).catch(() => null);
    if (cred?.apiKey) return { status: "ready", key: cred.apiKey };
    deps.log?.warn("openai provider credential could not be decrypted; refusing silent fallback to wallet", {
      orgId,
      credentialId: picked.id,
    });
    return { status: "broken" };
  }

  const paidByFor = async (orgId: string): Promise<"own" | "wallet" | "none"> => {
    const own = await resolveOwnOpenAiKey(orgId);
    if (own.status === "ready") return "own";
    if (own.status === "broken") return "none";
    if (deps.houseApiKey) {
      if (!deps.wallet) return "own";
      return (await deps.wallet.ready(orgId, "gpt-live").catch(() => "unavailable")) === "ready" ? "wallet" : "none";
    }
    if (deps.relay) {
      return (await deps.relay.ready(orgId).catch(() => "unavailable")) === "ready" ? "wallet" : "none";
    }
    return "none";
  };

  return {
    paidByFor,
    async availableFor(orgId: string): Promise<boolean> {
      return (await paidByFor(orgId)) !== "none";
    },
    async forOrg(orgId: string): Promise<MeetingGptLiveAccess | null> {
      const own = await resolveOwnOpenAiKey(orgId);
      if (own.status === "ready") return { voice: getByokVoice(orgId, own.key), paidBy: "own" };
      if (own.status === "broken") return null;
      const house = getHouseVoice();
      if (house) {
        if (!deps.wallet) return { voice: house, paidBy: "own" };
        const ready = await deps.wallet.ready(orgId, "gpt-live").catch(() => "unavailable" as const);
        if (ready !== "ready") return null;
        const wallet = deps.wallet;
        return {
          voice: house,
          paidBy: "wallet",
          ...(wallet.hold
            ? {
                hold: async ({ utteranceId, maxCostNanoUsd }) => {
                  const holdId = `meeting-speech-hold:${utteranceId}`;
                  const res = await wallet.hold!({
                    id: holdId,
                    orgId,
                    costNanoUsd: maxCostNanoUsd,
                    ttlMs: DIRECT_HOLD_TTL_MS,
                  });
                  return res === "held" ? holdId : null;
                },
              }
            : {}),
          ...(wallet.release ? { release: (holdId) => wallet.release!(holdId) } : {}),
          charge: ({ utteranceId, costNanoUsd }) =>
            wallet.charge({ orgId, costNanoUsd, key: `meeting-speech:${utteranceId}` }),
        };
      }
      if (deps.relay) {
        const ready = await deps.relay.ready(orgId).catch(() => "unavailable" as const);
        if (ready !== "ready") return null;
        return { voice: createRelayGptLiveVoice(deps.relay, orgId), paidBy: "wallet" };
      }
      return null;
    },
    closeSession(sessionId: string): void {
      houseVoice?.closeSession(sessionId);
      for (const v of byokPool.values()) v.closeSession(sessionId);
    },
    closeAll(): void {
      houseVoice?.closeAll();
      for (const v of byokPool.values()) v.closeAll();
      byokPool.clear();
    },
  };
}

/** Tracks metered Cloud VoiceOut wrappers so BYOK never falls back to wallet-billed TTS and keys stay stable. */
const meteredVoiceOutSpeak = new WeakMap<
  VoiceOut,
  (input: Parameters<VoiceOut["speak"]>[0], chargeKey?: string) => ReturnType<VoiceOut["speak"]>
>();

export function isWalletMeteredVoiceOut(voiceOut: VoiceOut | null | undefined): boolean {
  return Boolean(voiceOut && meteredVoiceOutSpeak.has(voiceOut));
}

/**
 * Wraps a server-key ElevenLabs `VoiceOut` on Cloud (`direct` wallet servers) so meeting speech is gated by the
 * workspace's Doug Wallet (`tts` service), restricted to recommended public voices, atomically held before synthesis,
 * and billed per character with an idempotent key.
 */
export function createMeteredMeetingVoiceOut(
  base: VoiceOut,
  wallet: {
    ready(orgId: string): Promise<"ready" | "off" | "empty" | "unserved" | "unavailable">;
    hold?: (input: {
      id: string;
      orgId: string;
      costNanoUsd: number;
      ttlMs: number;
    }) => Promise<"held" | "short" | "unknown">;
    release?: (id: string) => Promise<void>;
    charge(input: { orgId: string; costNanoUsd: number; key: string }): Promise<void>;
    log?: MeetingDeps["log"];
  },
): VoiceOut {
  const ready = async (orgId: string) => (await wallet.ready(orgId).catch(() => "unavailable")) === "ready";
  const speakInternal = async (
    input: Parameters<VoiceOut["speak"]>[0],
    chargeKey?: string,
  ): ReturnType<VoiceOut["speak"]> => {
    if (!isRecommendedVoice(input.voice)) {
      throw new VoiceOutError(400, "Only recommended public voices may be billed to Doug Wallet");
    }
    if (input.orgId && !(await ready(input.orgId))) {
      throw new VoiceOutError(402, "Doug Wallet can't pay for meeting voice here");
    }
    const model = input.model ?? VOICE_OUT_MODEL;
    const costNanoUsd = Math.round(input.text.length * VOICE_OUT_NANO_USD_PER_CHAR[model]);
    let holdId: string | null = null;
    if (input.orgId && costNanoUsd > 0 && wallet.hold) {
      const id = `meeting-tts-hold:${chargeKey ?? randomUUID()}`;
      const held = await wallet.hold({ id, orgId: input.orgId, costNanoUsd, ttlMs: DIRECT_HOLD_TTL_MS });
      if (held !== "held") {
        throw new VoiceOutError(402, "Doug Wallet doesn't have enough credits for meeting voice");
      }
      holdId = id;
    }
    try {
      const res = await base.speak(input);
      if (input.orgId && costNanoUsd > 0) {
        const key = chargeKey ?? `meeting-tts:${randomUUID()}`;
        await chargeWithRetry(() => wallet.charge({ orgId: input.orgId!, costNanoUsd, key }), wallet.log, {
          orgId: input.orgId,
          key,
          costNanoUsd,
        });
      }
      return res;
    } finally {
      if (holdId && wallet.release) await wallet.release(holdId).catch(() => {});
    }
  };
  const wrapped: VoiceOut = {
    id: base.id,
    voices: () => base.voices(),
    defaultVoice: (gender) => base.defaultVoice(gender),
    availableFor: ready,
    speak: (input) => speakInternal(input),
    stream: (input) => base.stream(input),
    preview: (voice, orgId) => base.preview(voice, orgId),
  };
  meteredVoiceOutSpeak.set(wrapped, speakInternal);
  return wrapped;
}

/**
 * The assistant's voice in an external call (docs/adr/doug-0238-meeting-live-assistant.md): one line at a time per
 * session, in the order they were asked, each a row of `meeting_utterances`. The words come only from this server; the
 * sound is made here (the voice engine's key never reaches the worker) and streamed as PCM.
 *
 * The order is kept by this process's queue and, between servers, by the one `speaking` row a session may have.
 */

/** A question right after it spoke needs no name in it (longer while actively presenting on screen). */
export const MEETING_FOLLOW_UP_MS = 25_000;
export const MEETING_PRESENTING_FOLLOW_UP_MS = 45_000;
/** The most of the worker's buffer kept full: enough to never stutter, little enough that a stop is a stop. */
const AHEAD_MS = 1500;
/** A line still marked as being said after this belongs to a server that stopped while saying it. */
const SPEAKING_LOST_MS = 60_000;
/** Faster crash recovery when the worker confirms no utterance is active on the mic. */
const SPEAKING_IDLE_RECLAIM_MS = 12_000;
/** How long a line waits for the one another server is saying. */
const TURN_WAIT_MS = 45_000;
/** Minimum natural silence gap after a remote participant speaks before Doug unmutes (avoids interrupting). */
const FLOOR_GAP_MS = 750;
/** Max polite floor-wait time for answers/notices vs brief holding lines. */
const FLOOR_WAIT_MS = 14_000;
const FLOOR_WAIT_HOLDING_MS = 4_000;
/** 160 ms of 24 kHz mono PCM16 silence before chunk 0 so Meet's WebRTC unmute ramp never clips the first syllable. */
const UNMUTE_BEAT_PCM = new Uint8Array((GPT_LIVE_SAMPLE_RATE * 2 * 160) / 1000);
/** What `startSpeech` takes of the words, with room for its other fields in the worker's 2 KiB. */
const LABEL_BYTES = 1500;

export type MeetingUtteranceKind = "greeting" | "holding" | "answer" | "notice" | "tool";

/** What a synthesis hook answers: PCM as the worker takes it, or a recording ffmpeg reads. */
export type MeetingSpeechSound = { pcm: Uint8Array } | { audio: Uint8Array };

export type SpeakResult = { ok: true; utteranceId: string } | { ok: false; reason: MeetingMediaRefusal };

// ── The sound ────────────────────────────────────────────────────────────────

/** Lines said again and again (the greeting, "pera aí"): their sound is made once per voice. */
const CACHED_KINDS: readonly MeetingUtteranceKind[] = ["greeting", "holding"];
const CACHE_MAX = 64;
const soundCache = new Map<string, Uint8Array>();
/** Which hook made it: two servers in one process (the tests) never share a voice. */
const makers = new WeakMap<object, number>();
let made = 0;
function makerOf(maker: object) {
  const known = makers.get(maker) ?? ++made;
  makers.set(maker, known);
  return known;
}

export type MeetingVoiceEngineKind = "local" | "gpt-live" | "elevenlabs" | "none";
export type MeetingVoicePaidBy = "own" | "wallet" | "none";

async function resolveGptLive(
  deps: Pick<MeetingDeps, "gptLiveVoice" | "gptLiveVoiceFor">,
  orgId: string,
): Promise<MeetingGptLiveAccess | null> {
  if (deps.gptLiveVoiceFor) return deps.gptLiveVoiceFor.forOrg(orgId);
  if (deps.gptLiveVoice) return { voice: deps.gptLiveVoice, paidBy: "own" };
  return null;
}

/** Which voice engine speaks for this workspace and who pays for it (`own` key vs Doug `wallet`). */
export async function meetingVoiceInfo(
  deps: Pick<MeetingDeps, "voiceOut" | "gptLiveVoice" | "gptLiveVoiceFor" | "synthesizeSpeech">,
  orgId: string,
  speechMode: string,
): Promise<{ engine: MeetingVoiceEngineKind; paidBy: MeetingVoicePaidBy }> {
  if (deps.synthesizeSpeech) return { engine: "local", paidBy: "own" };
  // "Local only": the words of the workspace go to no outside engine, the assistant's included.
  if (speechMode === "local_only") return { engine: "none", paidBy: "none" };
  if (deps.gptLiveVoiceFor) {
    const paidBy = await deps.gptLiveVoiceFor.paidByFor(orgId);
    if (paidBy !== "none") return { engine: "gpt-live", paidBy };
  } else if (deps.gptLiveVoice) {
    return { engine: "gpt-live", paidBy: "own" };
  }
  if (deps.voiceOut && ((await deps.voiceOut.availableFor?.(orgId)) ?? true)) {
    return { engine: "elevenlabs", paidBy: deps.voiceOut.availableFor ? "wallet" : "own" };
  }
  return { engine: "none", paidBy: "none" };
}

/** Which voice synthesis engine will speak for this workspace under its audio rule. */
export async function meetingVoiceEngine(
  deps: Pick<MeetingDeps, "voiceOut" | "gptLiveVoice" | "gptLiveVoiceFor" | "synthesizeSpeech">,
  orgId: string,
  speechMode: string,
): Promise<MeetingVoiceEngineKind> {
  return (await meetingVoiceInfo(deps, orgId, speechMode)).engine;
}

/** Whether this session could be heard at all: a voice engine, and one its audio rule allows. */
export async function meetingVoiceAvailable(
  deps: Pick<MeetingDeps, "voiceOut" | "gptLiveVoice" | "gptLiveVoiceFor" | "synthesizeSpeech">,
  orgId: string,
  speechMode: string,
): Promise<boolean> {
  return (await meetingVoiceEngine(deps, orgId, speechMode)) !== "none";
}

type SoundSource =
  | { kind: "buffer"; pcm: Uint8Array; chars: number; costNanoUsd: number }
  | {
      kind: "live_stream";
      stream: AsyncIterable<Uint8Array>;
      chars: number;
      cacheKey: string | null;
      gptAccess: MeetingGptLiveAccess;
    };

async function configuredVoiceOf(deps: MeetingDeps, orgId: string): Promise<string | null> {
  const [settings] = await deps.db
    .select({ voice: schema.organizationSettings.meetingVoice })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  const raw = settings?.voice;
  if (!raw) return null;
  if (isGptLiveVoiceId(raw) || isVoiceOutId(raw)) return raw;
  return null;
}

function languageHintOf(text: string): "pt" | "en" {
  const lower = text.toLowerCase();
  return /\b(the|hold on|hi everyone|done,|i'll|let me|screen|can't)\b/.test(lower) ? "en" : "pt";
}

/** Resolves voice availability and GPT-Live access once for a single utterance turn. */
async function resolveVoiceForTurn(
  deps: Pick<MeetingDeps, "voiceOut" | "gptLiveVoice" | "gptLiveVoiceFor" | "synthesizeSpeech">,
  orgId: string,
  speechMode: string,
): Promise<{ voiced: boolean; gptAccess: MeetingGptLiveAccess | null }> {
  if (deps.synthesizeSpeech) return { voiced: true, gptAccess: null };
  if (speechMode === "local_only") return { voiced: false, gptAccess: null };
  const gptAccess = await resolveGptLive(deps, orgId);
  if (gptAccess) return { voiced: true, gptAccess };
  const eleven = Boolean(deps.voiceOut && ((await deps.voiceOut.availableFor?.(orgId)) ?? true));
  return { voiced: eleven, gptAccess: null };
}

async function soundOf(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  line: { id: string; text: string; kind: MeetingUtteranceKind },
  signal: AbortSignal,
  prefetchedGptAccess?: { resolved: true; access: MeetingGptLiveAccess | null },
): Promise<SoundSource> {
  const chosen = await configuredVoiceOf(deps, session.orgId);
  const gptAccess = deps.synthesizeSpeech
    ? null
    : prefetchedGptAccess
      ? prefetchedGptAccess.access
      : await resolveGptLive(deps, session.orgId);
  const maker = deps.synthesizeSpeech ?? gptAccess?.voice ?? deps.voiceOut;
  if (!maker) throw new Error("no voice engine");

  const useGptLive = !deps.synthesizeSpeech && Boolean(gptAccess);
  const lang = languageHintOf(line.text);
  const voice = useGptLive
    ? chosen && isGptLiveVoiceId(chosen)
      ? chosen
      : lang === "en"
        ? "cedar"
        : "tempo"
    : chosen && isVoiceOutId(chosen) && (!isWalletMeteredVoiceOut(deps.voiceOut) || isRecommendedVoice(chosen))
      ? chosen
      : deps.synthesizeSpeech
        ? DEFAULT_VOICE_OUT
        : ((await deps.voiceOut?.defaultVoice("male")) ?? DEFAULT_VOICE_OUT);

  // Scope cached audio per organization so tenants never share synthesized phrases or bypass wallet readiness.
  const key = CACHED_KINDS.includes(line.kind) ? `${session.orgId}|${makerOf(maker)}|${voice}|${line.text}` : null;
  const kept = key ? soundCache.get(key) : undefined;
  if (kept) return { kind: "buffer", pcm: kept, chars: 0, costNanoUsd: 0 };

  if (deps.synthesizeSpeech) {
    const sound = await deps.synthesizeSpeech({ orgId: session.orgId, voice, text: line.text, signal });
    const pcm = "pcm" in sound ? sound.pcm : await toMeetingPcm(sound.audio, signal);
    if (key) storeCachedSound(key, pcm);
    return { kind: "buffer", pcm, chars: line.text.length, costNanoUsd: 0 };
  }

  if (gptAccess) {
    // True real-time streaming PCM from GPT-Live 1.2 (24 kHz mono PCM16, zero ffmpeg transcoding).
    return {
      kind: "live_stream",
      stream: gptAccess.voice.speakStream({
        sessionKey: session.id,
        voice,
        text: line.text,
        language: lang,
        signal,
      }),
      chars: line.text.length,
      cacheKey: key,
      gptAccess,
    };
  }

  const speakFn = meteredVoiceOutSpeak.get(deps.voiceOut!);
  const speakInput = {
    voice,
    text: line.text,
    model: VOICE_OUT_FAST_MODEL,
    orgId: session.orgId,
  } as const;
  const { bytes } = speakFn
    ? await speakFn(speakInput, `meeting-tts:${line.id}`)
    : await deps.voiceOut!.speak(speakInput);
  const costNanoUsd = Math.round(line.text.length * VOICE_OUT_NANO_USD_PER_CHAR[VOICE_OUT_FAST_MODEL]);
  const pcm = await toMeetingPcm(bytes, signal);
  if (key) storeCachedSound(key, pcm);
  return { kind: "buffer", pcm, chars: line.text.length, costNanoUsd };
}

function storeCachedSound(key: string, pcm: Uint8Array) {
  if (!pcm.byteLength) return;
  const oldest = soundCache.size >= CACHE_MAX ? soundCache.keys().next().value : undefined;
  if (oldest !== undefined) soundCache.delete(oldest);
  soundCache.set(key, pcm);
}

// ── The queue ────────────────────────────────────────────────────────────────

interface Lane {
  /** The last line asked for: the next waits for it. */
  tail: Promise<unknown>;
  /** What stops every line asked for so far; a new one each time the session is silenced. */
  stop: AbortController;
  /** Per-utterance abort controllers so turn superseding never aborts a newer turn's queued lines. */
  lines: Map<string, { turnId: string | null; stop: AbortController }>;
  open: number;
}
const lanes = new Map<string, Lane>();

function laneOf(sessionId: string): Lane {
  let lane = lanes.get(sessionId);
  if (!lane) {
    lane = { tail: Promise.resolve(), stop: new AbortController(), lines: new Map(), open: 0 };
    lanes.set(sessionId, lane);
  }
  return lane;
}

/** Graceful server shutdown: aborts every active speech lane and waits up to `timeoutMs` so charges settle cleanly. */
export async function drainActiveMeetingSpeech(timeoutMs = 5_000): Promise<void> {
  const tails: Promise<unknown>[] = [];
  for (const lane of lanes.values()) {
    lane.stop.abort();
    for (const entry of lane.lines.values()) entry.stop.abort();
    tails.push(lane.tail.catch(() => {}));
  }
  if (tails.length === 0) return;
  await Promise.race([Promise.all(tails), Bun.sleep(timeoutMs)]);
}

type UtteranceRow = typeof meetingUtterances.$inferSelect;
type Ending = { status: "spoken" | "cancelled" | "failed"; reason?: string };

/** Moves a line on only from where it is: one already cancelled stays cancelled. */
async function moveLine(
  deps: Pick<MeetingDeps, "db">,
  id: string,
  from: string[],
  set: Partial<typeof meetingUtterances.$inferInsert>,
): Promise<UtteranceRow | null> {
  const [row] = await deps.db
    .update(meetingUtterances)
    .set(set)
    .where(and(eq(meetingUtterances.id, id), inArray(meetingUtterances.status, from)))
    .returning();
  return row ?? null;
}

/** The session's one `speaking` place, waiting for whoever has it. `took: false`: cancelled, or it never came free. */
async function takeFloor(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  id: string,
  signal: AbortSignal,
): Promise<{ took: boolean; waited: boolean }> {
  const until = Date.now() + TURN_WAIT_MS;
  let waited = false;
  while (!signal.aborted && Date.now() < until) {
    const lost = await deps.db
      .update(meetingUtterances)
      .set({ status: "failed", reason: "lost", endedAt: new Date() })
      .where(
        and(
          eq(meetingUtterances.sessionId, session.id),
          eq(meetingUtterances.status, "speaking"),
          lt(meetingUtterances.startedAt, new Date(Date.now() - SPEAKING_LOST_MS)),
        ),
      )
      .returning({ id: meetingUtterances.id });
    if (lost.length > 0) {
      const link = mediaLinkOf(deps.bridge, session);
      if (link) {
        for (const row of lost) {
          await link.media.stopSpeech(link.workerUrl, session.id, row.id, link.auth).catch(() => {});
        }
      }
    } else {
      // Fast crash recovery: if a `speaking` row is older than 12 s and the worker confirms nothing is on the mic, reclaim it.
      const [stuck] = await deps.db
        .select({ id: meetingUtterances.id })
        .from(meetingUtterances)
        .where(
          and(
            eq(meetingUtterances.sessionId, session.id),
            eq(meetingUtterances.status, "speaking"),
            lt(meetingUtterances.startedAt, new Date(Date.now() - SPEAKING_IDLE_RECLAIM_MS)),
          ),
        )
        .limit(1);
      if (stuck) {
        const link = mediaLinkOf(deps.bridge, session);
        const st = link ? await link.media.mediaStatus(link.workerUrl, session.id).catch(() => null) : null;
        if (st && st.activeSpeechId !== stuck.id) {
          await moveLine(deps, stuck.id, ["speaking"], { status: "failed", reason: "lost", endedAt: new Date() });
        }
      }
    }
    try {
      // In a transaction of its own: a refusal by the unique index undoes nothing else.
      const took = await deps.db.transaction((tx) =>
        moveLine({ db: tx as unknown as MeetingDeps["db"] }, id, ["queued"], {
          status: "speaking",
          startedAt: new Date(),
        }),
      );
      return { took: took !== null, waited };
    } catch {
      waited = true;
      await pause(400, signal);
    }
  }
  return { took: false, waited };
}

/** The words as the worker keeps them for its `media_state`, within its 2 KiB. */
function labelOf(text: string): string {
  let label = clipWhole(text, 1000);
  while (new TextEncoder().encode(JSON.stringify(label)).byteLength > LABEL_BYTES) {
    label = clipWhole(label, Math.floor(label.length * 0.8));
  }
  return label;
}

class PreStartCancelError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

async function startLine(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  line: { id: string; text: string },
  signal: AbortSignal,
  freshSession?: MeetingSessionRow,
): Promise<MeetingMediaLink> {
  if (signal.aborted) throw new PreStartCancelError("cancelled");
  // Cross-replica cancellation fence: verify utterance row, live session, and governance pause right before unmuting.
  const [utt] = await deps.db
    .select({ status: meetingUtterances.status, reason: meetingUtterances.reason })
    .from(meetingUtterances)
    .where(eq(meetingUtterances.id, line.id));
  if (utt?.status !== "speaking") throw new PreStartCancelError(utt?.reason ?? "cancelled");
  const fresh = freshSession ?? (await readMeetingSession(deps, session.orgId, session.id));
  const refusal = fresh ? mediaRefusal(deps.bridge, fresh, "microphone") : "not_live";
  if (!fresh || refusal) throw new PreStartCancelError(refusal ?? "not_live");
  if (await checkGuardrailPause(deps.db, fresh.orgId, { agentId: fresh.agentId, personWaiting: false })) {
    throw new PreStartCancelError("paused");
  }
  const start = async (row: MeetingSessionRow) => {
    const link = mediaLinkOf(deps.bridge, row);
    if (!link) throw new Error("the worker has no media");
    await link.media.startSpeech(link.workerUrl, row.id, line.id, { ...link.auth, text: labelOf(line.text) });
    return link;
  };
  try {
    return await start(fresh);
  } catch (error) {
    if (!isStale(error)) throw error;
    const renewed = await renewedSession(deps, fresh);
    if (!renewed) throw error;
    return start(renewed);
  }
}

/**
 * Polite floor-wait before unmuting: if a remote participant is actively speaking (or stopped talking less than
 * `FLOOR_GAP_MS` ago), wait cleanly for a natural pause instead of cutting over the middle of their sentence.
 */
async function waitForClearFloor(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  const link = mediaLinkOf(deps.bridge, session);
  if (!link) return false;
  let waited = false;
  while (!signal.aborted && Date.now() < deadline) {
    const status = await link.media.mediaStatus(link.workerUrl, session.id).catch(() => null);
    if (!status) return waited;
    const active = status.participantSpeaking === true;
    const recentGap =
      typeof status.lastParticipantSpeechMs === "number" && status.lastParticipantSpeechMs < FLOOR_GAP_MS;
    if (!active && !recentGap) return waited;
    waited = true;
    await pause(220, signal);
  }
  return waited;
}

/** Sends one PCM chunk with backpressure retry and periodic DB/guardrail checks. */
async function pushOneChunk(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  link: MeetingMediaLink,
  id: string,
  seq: number,
  chunk: Uint8Array,
  final: boolean,
  signal: AbortSignal,
): Promise<{ ok: true; queuedMs: number } | { ok: false; ending: Ending }> {
  let queuedMs = 0;
  for (let tries = 0; ; tries++) {
    if (signal.aborted) return { ok: false, ending: { status: "cancelled" } };
    try {
      const receipt = await link.media.pushSpeechPcm(link.workerUrl, session.id, id, seq, chunk, {
        ...link.auth,
        final,
      });
      queuedMs = receipt.queuedMs ?? 0;
      break;
    } catch (error) {
      if (isBackpressure(error) && tries < 20) {
        await pause(250, signal);
        continue;
      }
      // Worker cancelled locally on participant barge-in (or silenced on another server): treat cleanly, not as failure.
      if (isStale(error)) {
        const [row] = await deps.db
          .select({ status: meetingUtterances.status, reason: meetingUtterances.reason })
          .from(meetingUtterances)
          .where(eq(meetingUtterances.id, id));
        if (row?.status === "cancelled") {
          return { ok: false, ending: { status: "cancelled", reason: row.reason ?? "barge_in" } };
        }
        const status = await link.media.mediaStatus(link.workerUrl, session.id).catch(() => null);
        if (status?.participantSpeaking) {
          return { ok: false, ending: { status: "cancelled", reason: "barge_in" } };
        }
      }
      throw error;
    }
  }
  if (queuedMs > AHEAD_MS) await pause(queuedMs - AHEAD_MS, signal);
  if (seq % 5 === 4) {
    const [row] = await deps.db
      .select({ status: meetingUtterances.status, reason: meetingUtterances.reason })
      .from(meetingUtterances)
      .where(eq(meetingUtterances.id, id));
    if (row?.status !== "speaking") {
      return { ok: false, ending: { status: "cancelled", reason: row?.reason ?? undefined } };
    }
    if (await checkGuardrailPause(deps.db, session.orgId, { agentId: session.agentId, personWaiting: false })) {
      return { ok: false, ending: { status: "cancelled", reason: "paused" } };
    }
  }
  return { ok: true, queuedMs };
}

/** Waits for the worker to finish playing buffered PCM and verifies authoritative terminal outcome. */
async function drainPlayback(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  link: MeetingMediaLink,
  id: string,
  queuedMs: number,
  signal: AbortSignal,
): Promise<Ending> {
  const until = Date.now() + queuedMs + 5000;
  let statusFails = 0;
  let stillActive = true;
  let authoritative: { state: string; reason?: string } | null = null;
  while (!signal.aborted && Date.now() < until) {
    const status = await link.media.mediaStatus(link.workerUrl, session.id).catch(() => null);
    if (!status) {
      if (++statusFails >= 3) return { status: "failed", reason: "worker" };
      await pause(200, signal);
      continue;
    }
    statusFails = 0;
    if (status.activeSpeechId !== id) {
      stillActive = false;
      if (status.lastSpeech?.id === id) {
        authoritative = { state: status.lastSpeech.state, reason: status.lastSpeech.reason };
      }
      break;
    }
    await pause(Math.min(400, Math.max(120, status.speechQueuedMs)), signal);
  }
  if (signal.aborted) return { status: "cancelled" };
  if (stillActive) return { status: "failed", reason: "timeout" };
  if (authoritative) {
    if (authoritative.state === "ended") return { status: "spoken" };
    if (authoritative.state === "cancelled") return { status: "cancelled", reason: authoritative.reason };
    return { status: "failed", reason: authoritative.reason ?? "worker" };
  }
  const [after] = await deps.db
    .select({ status: meetingUtterances.status, reason: meetingUtterances.reason })
    .from(meetingUtterances)
    .where(eq(meetingUtterances.id, id));
  if (after && after.status !== "speaking") {
    return {
      status: after.status === "spoken" ? "spoken" : after.status === "cancelled" ? "cancelled" : "failed",
      reason: after.reason ?? undefined,
    };
  }
  return { status: "spoken" };
}

const isRealMediaBridge = (bridge: MeetingDeps["bridge"]) =>
  Boolean(bridge && (bridge.name.startsWith("http-meeting-bridge") || bridge.name === "relay"));

/** Sends a buffered PCM track a little ahead of what is heard, then waits until it was all heard. */
async function stream(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  link: MeetingMediaLink,
  id: string,
  pcm: Uint8Array,
  signal: AbortSignal,
): Promise<Ending> {
  // Prepend brief silence on real workers (including relay-wrapped HTTP bridges) so Meet's unmute ramp never clips syllable 1.
  const padded = isRealMediaBridge(deps.bridge) && pcm.byteLength > 0 ? Buffer.concat([UNMUTE_BEAT_PCM, pcm]) : pcm;
  const chunks = pcmChunks(padded);
  let queuedMs = 0;
  for (const [seq, chunk] of chunks.entries()) {
    const pushed = await pushOneChunk(deps, session, link, id, seq, chunk, seq === chunks.length - 1, signal);
    if (!pushed.ok) return pushed.ending;
    queuedMs = pushed.queuedMs;
  }
  return drainPlayback(deps, session, link, id, queuedMs, signal);
}

/** Pulls the first non-empty PCM chunk from a live stream before unmuting Meet's mic. */
async function peekLiveStream(
  stream: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): Promise<{ first: Uint8Array; rest: AsyncIterator<Uint8Array> } | null> {
  const iter = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      if (signal.aborted) {
        await iter.return?.().catch(() => {});
        return null;
      }
      const next = await iter.next();
      if (next.done) return null;
      if (next.value.byteLength > 0) return { first: next.value, rest: iter };
    }
  } catch (err) {
    await iter.return?.().catch(() => {});
    throw err;
  }
}

/** Streams live PCM chunks straight from GPT-Live 1.2 into the worker as they arrive, without waiting for full synthesis. */
async function streamLive(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  link: MeetingMediaLink,
  id: string,
  firstPiece: Uint8Array,
  rest: AsyncIterator<Uint8Array>,
  cacheKey: string | null,
  signal: AbortSignal,
  opts: { maxBytes?: number; onBytes?: (count: number) => void } = {},
): Promise<{ ending: Ending; bytesSpoken: number }> {
  const chunkSize = MEETING_MEDIA_DEFAULTS.pcmChunkBytes;
  let pending: Uint8Array<ArrayBufferLike> = isRealMediaBridge(deps.bridge)
    ? new Uint8Array(UNMUTE_BEAT_PCM)
    : new Uint8Array(0);
  const recorded: Uint8Array[] = [];
  let rawBytes = 0;
  let seq = 0;
  let queuedMs = 0;
  let capped = false;
  let finishedCleanly = false;

  const feed = async (piece: Uint8Array, alreadyCounted = false): Promise<Ending | null> => {
    if (!piece.byteLength) return null;
    let slicePiece = piece;
    if (opts.maxBytes !== undefined) {
      const remaining = opts.maxBytes - rawBytes;
      if (remaining <= 0) {
        capped = true;
        return null;
      }
      if (slicePiece.byteLength > remaining) {
        slicePiece = slicePiece.subarray(0, remaining);
        capped = true;
      }
    }
    rawBytes += slicePiece.byteLength;
    if (!alreadyCounted) opts.onBytes?.(slicePiece.byteLength);
    if (cacheKey) recorded.push(slicePiece);
    const merged = new Uint8Array(pending.byteLength + slicePiece.byteLength);
    merged.set(pending, 0);
    merged.set(slicePiece, pending.byteLength);
    pending = merged;
    while (pending.byteLength > chunkSize) {
      const slice = pending.subarray(0, chunkSize);
      pending = pending.subarray(chunkSize);
      const pushed = await pushOneChunk(deps, session, link, id, seq++, slice, false, signal);
      if (!pushed.ok) return pushed.ending;
      queuedMs = pushed.queuedMs;
    }
    return null;
  };

  try {
    const firstErr = await feed(firstPiece, true);
    if (firstErr) return { ending: firstErr, bytesSpoken: rawBytes };
    while (!capped) {
      if (signal.aborted) return { ending: { status: "cancelled" }, bytesSpoken: rawBytes };
      const next = await rest.next();
      if (next.done) {
        finishedCleanly = true;
        break;
      }
      const err = await feed(next.value);
      if (err) return { ending: err, bytesSpoken: rawBytes };
    }
  } finally {
    await rest.return?.().catch(() => {});
  }

  if (rawBytes === 0) return { ending: { status: "failed", reason: "no_audio" }, bytesSpoken: 0 };
  if (cacheKey && finishedCleanly && !capped && recorded.length > 0) {
    const full = new Uint8Array(rawBytes);
    let offset = 0;
    for (const part of recorded) {
      full.set(part, offset);
      offset += part.byteLength;
    }
    storeCachedSound(cacheKey, full);
  }
  const pushed = await pushOneChunk(deps, session, link, id, seq, pending, true, signal);
  if (!pushed.ok) return { ending: pushed.ending, bytesSpoken: rawBytes };
  queuedMs = pushed.queuedMs;
  const ending = await drainPlayback(deps, session, link, id, queuedMs, signal);
  return { ending, bytesSpoken: rawBytes };
}

/** Pre-warms GPT-Live 1.2 WebSocket while the LLM thinks (BYOK/Self-Host only; skipped on wallet keys to avoid idle billing). */
export async function warmMeetingVoice(
  deps: Pick<MeetingDeps, "db" | "gptLiveVoice" | "gptLiveVoiceFor" | "synthesizeSpeech">,
  session: Pick<MeetingSessionRow, "id" | "orgId" | "speechMode">,
  language: "pt" | "en" = "pt",
): Promise<void> {
  if (deps.synthesizeSpeech || session.speechMode === "local_only") return;
  const access = await resolveGptLive(deps, session.orgId).catch(() => null);
  if (!access || access.paidBy === "wallet" || !access.voice.warmSession) return;
  const chosen = await configuredVoiceOf(deps as MeetingDeps, session.orgId).catch(() => null);
  const voice = chosen && isGptLiveVoiceId(chosen) ? chosen : language === "en" ? "cedar" : "tempo";
  access.voice.warmSession({ sessionKey: session.id, voice, language });
}

/** Checks whether a queued/about-to-speak line has been superseded by a finished/cancelled turn or a newer screen. */
async function staleReasonOf(
  deps: Pick<MeetingDeps, "db">,
  session: MeetingSessionRow,
  line: { kind: MeetingUtteranceKind; turnId?: string | null; screenShareId?: string | null },
): Promise<"superseded" | null> {
  if (line.screenShareId && session.screenShare?.shareId !== line.screenShareId) return "superseded";
  if (!line.turnId) return null;
  const [turn] = await deps.db
    .select({ status: meetingTurns.status, spoken: meetingTurns.spoken })
    .from(meetingTurns)
    .where(eq(meetingTurns.id, line.turnId));
  if (!turn) return null;
  // Never drop explicit status notices ("busy", "stopped", "failed") or greetings; only holding/tool/answer lines supersede.
  if (line.kind !== "notice" && line.kind !== "greeting" && turn.status === "cancelled") return "superseded";
  // Never speak a queued "pera aí, vou buscar..." holding line after its turn already answered or switched screen!
  if (line.kind === "holding" && (turn.status !== "running" || turn.spoken)) return "superseded";
  return null;
}

async function sayLine(
  deps: MeetingDeps,
  asked: MeetingSessionRow,
  line: { id: string; text: string; kind: MeetingUtteranceKind; turnId?: string | null; screenShareId?: string | null },
  sound: Promise<SoundSource | null>,
  signal: AbortSignal,
): Promise<SpeakResult> {
  const ready = await sound;
  const session = await readMeetingSession(deps, asked.orgId, asked.id);
  const refusal = session ? mediaRefusal(deps.bridge, session, "microphone") : "not_live";
  const stale = session && !signal.aborted && !refusal ? await staleReasonOf(deps, session, line) : null;
  if (signal.aborted || !session || refusal || stale || !ready) {
    const reason: MeetingMediaRefusal = stale ?? (signal.aborted ? "cancelled" : (refusal ?? "failed"));
    const kept = await moveLine(deps, line.id, ["queued"], {
      status: reason === "failed" ? "failed" : "cancelled",
      reason,
      endedAt: new Date(),
    });
    if (!kept) {
      const [row] = await deps.db
        .select({ reason: meetingUtterances.reason })
        .from(meetingUtterances)
        .where(eq(meetingUtterances.id, line.id));
      if (row?.reason === "superseded") return { ok: false, reason: "superseded" };
    }
    return { ok: false, reason };
  }
  const floor = await takeFloor(deps, session, line.id, signal);
  if (!floor.took) {
    await moveLine(deps, line.id, ["queued"], { status: "cancelled", reason: "cancelled", endedAt: new Date() });
    return { ok: false, reason: "cancelled" };
  }
  // Re-check only when `takeFloor` actually waited; on immediate floor acquisition reuse the session just read.
  const freshAfterFloor = floor.waited ? await readMeetingSession(deps, asked.orgId, asked.id) : session;
  if (floor.waited) {
    const staleAfterFloor = freshAfterFloor ? await staleReasonOf(deps, freshAfterFloor, line) : "superseded";
    if (staleAfterFloor) {
      await moveLine(deps, line.id, ["speaking"], { status: "cancelled", reason: "superseded", endedAt: new Date() });
      return { ok: false, reason: "superseded" };
    }
  }
  // Polite turn-taking: share one floor-wait deadline across the utterance so it never double-waits.
  const floorDeadline = Date.now() + (line.kind === "holding" ? FLOOR_WAIT_HOLDING_MS : FLOOR_WAIT_MS);
  const waitedFloor = await waitForClearFloor(deps, session, floorDeadline, signal);
  if (signal.aborted) {
    await moveLine(deps, line.id, ["speaking"], { status: "cancelled", reason: "cancelled", endedAt: new Date() });
    return { ok: false, reason: "cancelled" };
  }
  const freshBeforeMic = waitedFloor ? await readMeetingSession(deps, asked.orgId, asked.id) : freshAfterFloor;
  if (waitedFloor) {
    const staleBeforeMic = freshBeforeMic ? await staleReasonOf(deps, freshBeforeMic, line) : "superseded";
    if (staleBeforeMic) {
      await moveLine(deps, line.id, ["speaking"], { status: "cancelled", reason: "superseded", endedAt: new Date() });
      return { ok: false, reason: "superseded" };
    }
  }
  await refreshMeetingLive(deps, session.id);
  let ending: Ending = { status: "failed", reason: "worker" };
  let link: MeetingMediaLink | null = null;
  let startAttempted = false;
  let costNanoUsd = ready.kind === "buffer" ? ready.costNanoUsd : 0;
  let peeked: { first: Uint8Array; rest: AsyncIterator<Uint8Array> } | null = null;
  let handedToStreamLive = false;
  let liveHoldId: string | null = null;
  let liveBytesReceived = 0;
  let liveStartedAt = 0;
  const liveMaxSec = Math.min(45, Math.max(8, Math.ceil(line.text.length / 8)));
  const liveMaxBytes = liveMaxSec * GPT_LIVE_SAMPLE_RATE * 2;
  try {
    if (ready.kind === "buffer") {
      startAttempted = true;
      link = await startLine(deps, session, line, signal, freshBeforeMic ?? undefined);
      ending = await stream(deps, session, link, line.id, ready.pcm, signal);
    } else {
      // Reserve worst-case wallet credits atomically BEFORE opening OpenAI on Cloud house key.
      if (ready.gptAccess.hold) {
        liveHoldId = await ready.gptAccess.hold({
          utteranceId: line.id,
          maxCostNanoUsd: liveMaxSec * LIVE_VOICE_NANO_USD_PER_SECOND,
        });
        if (!liveHoldId) {
          ending = { status: "failed", reason: "no_voice" };
        }
      }
      if (!ready.gptAccess.hold || liveHoldId) {
        // Pull the first PCM chunk BEFORE unmuting the mic so Meet never sits open in silence during WS handshake
        // and the worker's 10s PCM starvation watchdog can never trip while connecting.
        let fallbackBuffer: { pcm: Uint8Array; costNanoUsd: number } | null = null;
        liveStartedAt = Date.now();
        try {
          peeked = await peekLiveStream(ready.stream, signal);
          if (peeked) liveBytesReceived += Math.min(peeked.first.byteLength, liveMaxBytes);
        } catch (liveErr) {
          if (signal.aborted) {
            ending = { status: "cancelled" };
          } else {
            deps.log?.warn("gpt-live speech failed before first audio", {
              sessionId: session.id,
              error: String(liveErr),
            });
            // Preserve payer choice: never silently switch a BYOK workspace to wallet-billed or third-party ElevenLabs.
            const canFallback =
              ready.gptAccess.paidBy !== "own" &&
              Boolean(deps.voiceOut) &&
              ((await deps.voiceOut!.availableFor?.(session.orgId)) ?? true);
            if (canFallback) {
              const voice = (await deps.voiceOut!.defaultVoice("male")) ?? DEFAULT_VOICE_OUT;
              const speakFn = meteredVoiceOutSpeak.get(deps.voiceOut!);
              const speakInput = {
                voice,
                text: line.text,
                model: VOICE_OUT_FAST_MODEL,
                orgId: session.orgId,
              } as const;
              const { bytes } = speakFn
                ? await speakFn(speakInput, `meeting-tts:${line.id}`)
                : await deps.voiceOut!.speak(speakInput);
              const pcm = await toMeetingPcm(bytes, signal);
              fallbackBuffer = {
                pcm,
                costNanoUsd: Math.round(line.text.length * VOICE_OUT_NANO_USD_PER_CHAR[VOICE_OUT_FAST_MODEL]),
              };
            } else {
              throw liveErr;
            }
          }
        }
        if (signal.aborted) {
          ending = { status: "cancelled" };
        } else if (fallbackBuffer) {
          await waitForClearFloor(deps, session, floorDeadline, signal);
          if (signal.aborted) {
            ending = { status: "cancelled" };
          } else {
            costNanoUsd = fallbackBuffer.costNanoUsd;
            startAttempted = true;
            link = await startLine(deps, session, line, signal);
            ending = await stream(deps, session, link, line.id, fallbackBuffer.pcm, signal);
          }
        } else if (!peeked) {
          ending = { status: "failed", reason: "no_audio" };
        } else {
          // Re-check floor & staleness right before unmuting in case the screen or turn changed during WS connect.
          await waitForClearFloor(deps, session, floorDeadline, signal);
          const latestBeforeStart = await readMeetingSession(deps, asked.orgId, asked.id);
          const staleNow = latestBeforeStart ? await staleReasonOf(deps, latestBeforeStart, line) : "superseded";
          if (signal.aborted || staleNow) {
            ending = { status: "cancelled", ...(staleNow ? { reason: staleNow } : {}) };
          } else {
            startAttempted = true;
            link = await startLine(deps, session, line, signal, latestBeforeStart ?? undefined);
            handedToStreamLive = true;
            const live = await streamLive(
              deps,
              session,
              link,
              line.id,
              peeked.first,
              peeked.rest,
              ready.cacheKey,
              signal,
              {
                maxBytes: ready.gptAccess.paidBy === "wallet" ? liveMaxBytes : undefined,
                onBytes: (n) => {
                  liveBytesReceived += n;
                },
              },
            );
            ending = live.ending;
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof PreStartCancelError) {
      startAttempted = false;
      ending = { status: "cancelled", reason: error.reason };
    } else {
      ending = signal.aborted ? { status: "cancelled" } : { status: "failed", reason: "worker" };
      if (!signal.aborted) deps.log?.warn("meeting speech failed", { sessionId: session.id, error: String(error) });
    }
  } finally {
    // Always close an unhanded peeked iterator (e.g. if startLine threw or line was cancelled before streamLive).
    if (peeked && !handedToStreamLive) {
      await peeked.rest.return?.().catch(() => {});
    }
    // Always bill any generated GPT-Live audio — even if streaming failed midway or was superseded — and release hold.
    if (ready.kind === "live_stream") {
      if (liveBytesReceived > 0) {
        const audioSec = Math.ceil(liveBytesReceived / (GPT_LIVE_SAMPLE_RATE * 2));
        const openSec = liveStartedAt > 0 ? Math.ceil((Date.now() - liveStartedAt) / 1000) : audioSec;
        const billedSec =
          ready.gptAccess.paidBy === "wallet"
            ? Math.min(liveMaxSec, Math.max(1, audioSec, openSec))
            : Math.max(1, audioSec);
        costNanoUsd = billedSec * LIVE_VOICE_NANO_USD_PER_SECOND;
        if (costNanoUsd > 0 && ready.gptAccess.charge) {
          await chargeWithRetry(() => ready.gptAccess.charge!({ utteranceId: line.id, costNanoUsd }), deps.log, {
            sessionId: session.id,
            utteranceId: line.id,
            costNanoUsd,
          });
        }
      }
      if (liveHoldId && ready.gptAccess.release) {
        await ready.gptAccess.release(liveHoldId).catch(() => {});
      }
    }
  }
  if (startAttempted && ending.status !== "spoken" && ending.reason !== "barge_in") {
    // Even if `startSpeech` timed out after the worker accepted it, stop the utterance so the mic never stays open.
    const stopLink = link ?? mediaLinkOf(deps.bridge, session);
    if (stopLink)
      await stopLink.media.stopSpeech(stopLink.workerUrl, session.id, line.id, stopLink.auth).catch(() => {});
  }
  const kept = await moveLine(deps, line.id, ["speaking"], {
    status: ending.status,
    reason: ending.reason ?? null,
    endedAt: new Date(),
    chars: ready.chars,
    costNanoUsd,
  });
  const [finalRow] = kept
    ? [kept]
    : await deps.db
        .select({ status: meetingUtterances.status, reason: meetingUtterances.reason })
        .from(meetingUtterances)
        .where(eq(meetingUtterances.id, line.id));
  const bargedIn = ending.reason === "barge_in" || finalRow?.reason === "barge_in";
  // The engine was paid whether or not the line was heard to its end.
  if (ready.chars > 0 || costNanoUsd > 0) {
    await deps.db
      .update(meetingUsage)
      .set({
        ttsChars: sql`${meetingUsage.ttsChars} + ${ready.chars}`,
        ttsCostNanoUsd: sql`${meetingUsage.ttsCostNanoUsd} + ${costNanoUsd}`,
      })
      .where(and(eq(meetingUsage.orgId, session.orgId), eq(meetingUsage.sessionId, session.id)));
  }
  const spoken = kept !== null && ending.status === "spoken";
  if (spoken) {
    await recordAudit(deps.db, {
      orgId: session.orgId,
      actor: { type: "agent", id: session.agentId },
      action: "meeting.spoke",
      target: { type: "meeting_session", id: session.id },
      details: { utteranceId: line.id, kind: line.kind, chars: line.text.length },
      channelId: session.channelId,
    }).catch(() => {});
  }
  const latest = spoken && line.kind !== "holding" ? await readMeetingSession(deps, session.orgId, session.id) : null;
  const followUpWindow = latest?.screenShare ? MEETING_PRESENTING_FOLLOW_UP_MS : MEETING_FOLLOW_UP_MS;
  await refreshMeetingLive(
    deps,
    session.id,
    // A holding phrase tells participants to keep talking while Doug looks up data, so it must not open a follow-up window.
    // A barge-in keeps the follow-up window open so the participant's interruption is answered naturally.
    spoken
      ? {
          followUpUntil: line.kind === "holding" ? null : new Date(nowOf(deps).getTime() + followUpWindow),
        }
      : bargedIn
        ? {
            followUpUntil: new Date(nowOf(deps).getTime() + MEETING_FOLLOW_UP_MS),
          }
        : {},
  );
  const superseded = ending.reason === "superseded" || finalRow?.reason === "superseded";
  return spoken
    ? { ok: true, utteranceId: line.id }
    : { ok: false, reason: bargedIn ? "barge_in" : superseded ? "superseded" : kept ? "failed" : "cancelled" };
}

/**
 * Says one line in the call, after the ones already asked for, and answers once it was heard or why it wasn't. The
 * words pass the workspace's DLP first; what it holds is never said. Its sound is made while the line waits.
 */
export async function speakInMeeting(
  deps: MeetingDeps,
  asked: MeetingSessionRow,
  input: { text: string; kind: MeetingUtteranceKind; turnId?: string | null; screenShareId?: string | null },
): Promise<SpeakResult> {
  const words = clipWhole(input.text.replace(/\s+/g, " ").trim(), VOICE_OUT_MAX_CHARS);
  if (!words) return { ok: false, reason: "failed" };
  const refusal = mediaRefusal(deps.bridge, asked, "microphone");
  if (refusal) return { ok: false, reason: refusal };
  const id = randomUUID();
  const lane = laneOf(asked.id);
  // Reserve before any await. The checks and synthesis may finish out of order. Even a refused
  // line leaves its successor behind all earlier lines, and silence applies during preparation.
  const laneSignal = lane.stop.signal;
  const previous = lane.tail;
  const done = Promise.withResolvers<void>();
  lane.tail = previous.then(() => done.promise);
  lane.open++;
  const aloneInLane = lane.open === 1;
  try {
    if (await checkGuardrailPause(deps.db, asked.orgId, { agentId: asked.agentId, personWaiting: false })) {
      return { ok: false, reason: "paused" };
    }
    const [voiceTurn, dlp] = await Promise.all([
      resolveVoiceForTurn(deps, asked.orgId, asked.speechMode),
      checkGuardrailDlp(deps.db, asked.orgId, words, {
        target: { type: "meeting_session", id: asked.id },
        agentId: asked.agentId,
        channelId: asked.channelId,
      }),
    ]);
    const reason = !voiceTurn.voiced ? "no_voice" : dlp.text === null ? "blocked" : null;
    await deps.db.insert(meetingUtterances).values({
      id,
      orgId: asked.orgId,
      sessionId: asked.id,
      turnId: input.turnId ?? null,
      kind: input.kind,
      // What the workspace holds isn't kept a second time.
      text: dlp.text ?? "",
      status: reason ? (reason === "blocked" ? "blocked" : "failed") : "queued",
      reason,
      ...(reason ? { endedAt: new Date() } : {}),
    });
    if (reason) return { ok: false, reason };
    const line = {
      id,
      text: dlp.text ?? "",
      kind: input.kind,
      turnId: input.turnId ?? null,
      screenShareId: input.screenShareId ?? null,
    };
    const lineStop = new AbortController();
    const signal = AbortSignal.any([laneSignal, lineStop.signal]);
    lane.lines.set(id, { turnId: input.turnId ?? null, stop: lineStop });
    // Reuse the GPT-Live access resolved above when this utterance didn't wait behind an earlier line on the lane
    // (avoiding a duplicate `resolveOwnOpenAiKey` + wallet probe while preserving fresh re-checks after queue waits).
    const prefetched = aloneInLane ? { resolved: true as const, access: voiceTurn.gptAccess } : undefined;
    // Buffer-based engines synthesize eagerly while waiting in queue; live streaming engines open only at their turn.
    const makeSound = (reusePrefetched: boolean) =>
      soundOf(deps, asked, line, signal, reusePrefetched ? prefetched : undefined).catch((error) => {
        if (!signal.aborted) deps.log?.warn("meeting speech not made", { sessionId: asked.id, error: String(error) });
        return null;
      });
    const eagerSound = deps.synthesizeSpeech || (!deps.gptLiveVoice && !deps.gptLiveVoiceFor) ? makeSound(true) : null;
    await previous;
    return await sayLine(deps, asked, line, eagerSound ?? makeSound(aloneInLane), signal).catch(
      (error): SpeakResult => {
        deps.log?.warn("meeting speech failed", { sessionId: asked.id, error: String(error) });
        return { ok: false, reason: "failed" };
      },
    );
  } finally {
    lane.lines.delete(id);
    lane.open--;
    if (lane.open === 0 && lanes.get(asked.id) === lane) lanes.delete(asked.id);
    done.resolve();
  }
}

/** Immediately aborts the in-process speech lane on worker barge-in so `pause()` wakes up at once. */
export function abortMeetingSpeechLane(
  deps: Pick<MeetingDeps, "gptLiveVoice" | "gptLiveVoiceFor">,
  sessionId: string,
): void {
  const lane = lanes.get(sessionId);
  if (lane) {
    lane.stop.abort();
    for (const entry of lane.lines.values()) entry.stop.abort();
    lane.stop = new AbortController();
  }
  deps.gptLiveVoice?.closeSession(sessionId);
  deps.gptLiveVoiceFor?.closeSession(sessionId);
}

/**
 * Cancels any speaking or queued utterances that belong to an older turn (e.g. when the screen switches to a new view
 * or a newer screen-share turn supersedes an earlier one) so Doug never keeps narrating a replaced screen, while
 * leaving `keepTurnId`'s own queued lines untouched.
 */
export async function cancelStaleSpeechForTurn(
  deps: MeetingStopDeps,
  session: MeetingSessionRow,
  keepTurnId?: string | null,
): Promise<number> {
  const filter = keepTurnId
    ? or(isNull(meetingUtterances.turnId), ne(meetingUtterances.turnId, keepTurnId))
    : undefined;
  const stopped = await deps.db
    .update(meetingUtterances)
    .set({ status: "cancelled", reason: "superseded", endedAt: new Date() })
    .where(
      and(
        eq(meetingUtterances.sessionId, session.id),
        inArray(meetingUtterances.status, ["queued", "speaking"]),
        ...(filter ? [filter] : []),
      ),
    )
    .returning({ id: meetingUtterances.id, startedAt: meetingUtterances.startedAt });
  if (stopped.length === 0) return 0;
  // Abort ONLY the superseded lines' controllers so `keepTurnId`'s queued lines keep running cleanly.
  const lane = lanes.get(session.id);
  if (lane) {
    for (const line of stopped) lane.lines.get(line.id)?.stop.abort();
  }
  const active = stopped.filter((r) => r.startedAt !== null);
  if (active.length > 0) {
    const link = mediaLinkOf(deps.bridge, session);
    if (link) {
      for (const line of active) {
        await link.media.stopSpeech(link.workerUrl, session.id, line.id, link.auth).catch(() => {});
      }
    }
  }
  if (session.interactive) await refreshMeetingLive(deps, session.id);
  return stopped.length;
}

/**
 * Silence, now: what is being said stops, what waited is never said, whichever server had it. For someone asking it in
 * the call, for a person ending it, and before the bot is told to leave (after that the worker takes no order).
 */
export async function silenceMeetingSession(deps: MeetingStopDeps, session: MeetingSessionRow): Promise<void> {
  abortMeetingSpeechLane(deps, session.id);
  const stopped = await deps.db
    .update(meetingUtterances)
    .set({ status: "cancelled", reason: "silenced", endedAt: new Date() })
    .where(and(eq(meetingUtterances.sessionId, session.id), inArray(meetingUtterances.status, ["queued", "speaking"])))
    .returning({ id: meetingUtterances.id, startedAt: meetingUtterances.startedAt });
  const link = mediaLinkOf(deps.bridge, session);
  if (link) {
    for (const line of stopped) {
      if (line.startedAt) await link.media.stopSpeech(link.workerUrl, session.id, line.id, link.auth).catch(() => {});
    }
  }
  if (session.interactive) await refreshMeetingLive(deps, session.id);
}

/** Records a worker-reported terminal speech failure/cancellation so the drain loop does not mark it spoken. */
export async function utteranceStopped(
  deps: Pick<MeetingDeps, "db">,
  sessionId: string,
  utteranceId: string,
  state: "failed" | "cancelled",
  reason?: string | null,
): Promise<void> {
  await deps.db
    .update(meetingUtterances)
    .set({ status: state, reason: reason ?? state, endedAt: new Date() })
    .where(
      and(
        eq(meetingUtterances.id, utteranceId),
        eq(meetingUtterances.sessionId, sessionId),
        inArray(meetingUtterances.status, ["queued", "speaking"]),
      ),
    );
}

/**
 * Keeps, once, that a line was heard: the worker's event numbers it in the transcript, among what everyone else said.
 * The words are the ones kept here, never the event's.
 */
export async function utteranceHeard(
  deps: Pick<MeetingDeps, "db">,
  session: MeetingSessionRow,
  utteranceId: string,
  seq: number,
): Promise<typeof schema.meetingSegments.$inferSelect | null> {
  return deps.db.transaction(async (tx) => {
    const [line] = await tx
      .update(meetingUtterances)
      .set({ segmentSeq: seq })
      .where(
        and(
          eq(meetingUtterances.id, utteranceId),
          eq(meetingUtterances.sessionId, session.id),
          isNull(meetingUtterances.segmentSeq),
        ),
      )
      .returning();
    if (!line?.text) return null;
    // Between what was said before and after: the worker's event carries a clock time, not the recording's.
    const [last] = await tx
      .select({ at: sql<number>`coalesce(max(${schema.meetingSegments.endMs}), 0)::int` })
      .from(schema.meetingSegments)
      .where(eq(schema.meetingSegments.sessionId, session.id));
    const at = Number(last?.at ?? 0);
    const [segment] = await tx
      .insert(schema.meetingSegments)
      .values({
        id: randomUUID(),
        orgId: session.orgId,
        sessionId: session.id,
        seq,
        kind: "assistant",
        speakerName: session.displayName,
        speakerConfidence: "high",
        text: line.text,
        startMs: at,
        endMs: at,
      })
      .onConflictDoNothing()
      .returning();
    return segment ?? null;
  });
}
