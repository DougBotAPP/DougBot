import type { WalletRelayClient, ZimMedia } from "@dougbot/adapters";
import { and, type Database, eq, isNotNull, isNull, lt, schema, sql } from "@dougbot/db";
import {
  HOUSE_VOICE_ENGINE,
  HOUSE_VOICE_URL,
  LIVE_VOICE_API,
  LIVE_VOICE_MODEL,
  LIVE_VOICE_NANO_USD_PER_SECOND,
  liveVoiceCost,
} from "@dougbot/providers/live-voice";
import type { OpenHouseSocket, OpenSideband, SidebandSocket } from "./live-voice";
import type { WalletCharges } from "./wallet/charges";
import { isUuid } from "./wallet/relay";

/**
 * The voices through Doug Wallet (docs/adr/doug-0135-doug-wallet.md §8.2, §8.3).
 *
 * The relay's side (`createRelayVoice`, on DougBot's own server with `WALLET_RELAY_SERVE=on`): the house voice's socket,
 * whose frames it passes both ways untouched while counting the seconds in which audio crossed it, and GPT-Live
 * sessions on the house's OpenAI key, which it creates and watches on its own sideband. It never takes a count from
 * the installation, closes each session at what the wallet pays for, and charges once when it ends, by a key of its own
 * (`wallet_relay_sessions`).
 *
 * The installation's side (`createRelayVoiceClient`): the same sessions opened through the relay, and what the relay
 * charged for one, read back when the installation settles it.
 */

const { walletRelaySessions: sessions } = schema;

/** The relay's bounds: it serves only the shapes DougBot's own apps send. */
export const RELAY_VOICE_LIMITS = {
  /** The longest session of any kind (a call's own limit). */
  maxSeconds: 60 * 60,
  /** Sessions one workspace's wallet may have open at once. */
  openPerWallet: 16,
  /** A GPT-Live session's request. */
  bodyBytes: 256_000,
  instructionsChars: 100_000,
  sdpChars: 64_000,
  /** One frame from the installation to the house voice's model (a few hundred ms of PCM16 in base64, or a command). */
  frameBytes: 256_000,
  /** One command on GPT-Live's sideband. */
  commandBytes: 16_384,
  /** Frames held while the model's socket opens. */
  queuedFrames: 64,
  /** A house voice session started at the relay waits this long for its socket. */
  pendingMs: 30_000,
} as const;

/** The house voice's price when the wallet's catalog doesn't say (the wallet service's own default for `qwen-live`). */
const HOUSE_DEFAULT_PER_MINUTE = 20;
/** How often a running session's seconds are written down, so a restart loses little. */
const PERSIST_EVERY_MS = 15_000;
/** What GPT-Live's sideband may carry from the installation: the server's side of a call (ADR doug-0006). */
const SIDEBAND_COMMANDS = new Set([
  "session.close",
  "session.instructions.append",
  "session.thinking.append",
  "session.commentary.append",
  "session.input_audio.mute",
  "session.input_audio.unmute",
]);
/** Frames that carry audio, either way: the person's microphone and the voice's answer. */
const AUDIO_EVENTS = new Set(["input_audio_buffer.append", "response.output_audio.delta", "response.audio.delta"]);

type Log = {
  info?(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
};

/** A refusal in the relay's API shape (`{ error: { code, message, params } }`). */
export interface RelayVoiceRefusal {
  ok: false;
  status: 400 | 402 | 404 | 409 | 429 | 503;
  code: string;
  message: string;
  params?: Record<string, unknown>;
}

/** What `GET voice/sessions/:key` answers: what a session was charged. `credits` is null until the charge is taken. */
export interface RelayVoiceCharge {
  seconds: number;
  credits: number | null;
  unpaid: number;
  ended: boolean;
}

/** One side of a socket the relay pipes: what it sends there. */
export interface RelayPeer {
  send(data: string): void;
  close(): void;
}

/** The other side's frames, handed to the relay. */
export interface RelayPipe {
  message(data: string): void;
  close(): void;
}

export interface RelayVoiceDeps {
  db: Database;
  /** The wallet service, signed straight: the house voice's list price and its charge. */
  media: Pick<ZimMedia, "catalog" | "chargeCall">;
  /** The relay's metered charges (GPT-Live). */
  charges: WalletCharges;
  /** A relayed wallet's credits; null when the wallet service didn't answer. */
  balance(wallet: string): Promise<number | null>;
  /** `EMPIRIO_API_KEY`: the house voice. */
  houseKey: string | null;
  /** `LIVE_VOICE_OPENAI_KEY`: GPT-Live. */
  openaiKey: string | null;
  openHouse: OpenHouseSocket;
  /** GPT-Live's sideband; null: the clock alone meters a session (tests). */
  openSideband: OpenSideband | null;
  fetch?: typeof fetch;
  log?: Log;
  /** Waits between a charge's tries (tests: 0). */
  retryMs?: number;
  now?: () => number;
}

interface HouseLive {
  id: string;
  wallet: string;
  /** Seconds the wallet pays for; and the wall clock's limit. */
  paidSeconds: number;
  maxSeconds: number;
  timer: ReturnType<typeof setTimeout>;
}

interface GptLiveWatch {
  id: string;
  providerSessionId: string;
  installationId: string;
  wallet: string;
  startedAt: number;
  maxSeconds: number;
  seconds: number | null;
  upstream: SidebandSocket | null;
  clients: Set<RelayPeer>;
  timers: ReturnType<typeof setTimeout>[];
  persistedAt: number;
}

const unref = <T>(t: T) => {
  (t as { unref?: () => void }).unref?.();
  return t;
};

const refusal = (
  status: RelayVoiceRefusal["status"],
  code: string,
  message: string,
  params?: Record<string, unknown>,
): RelayVoiceRefusal => ({ ok: false, status, code, message, ...(params ? { params } : {}) });

/** The type of a JSON frame, read only where it may carry audio (a frame without the word can't). */
function audioFrame(data: string): boolean {
  if (data.length < 32 || !data.includes("audio")) return false;
  try {
    const type = (JSON.parse(data) as { type?: unknown }).type;
    return typeof type === "string" && AUDIO_EVENTS.has(type);
  } catch {
    return false;
  }
}

/** The person's id as OpenAI sees it from the relay: the installation's own id, hashed with this installation. */
function relaySafetyId(installationId: string, safetyIdentifier: string) {
  return new Bun.CryptoHasher("sha256")
    .update(`wallet-relay|${installationId}|${safetyIdentifier}`)
    .digest("hex")
    .slice(0, 32);
}

export interface GptLiveRelayRequest {
  key: string;
  maxSeconds: number;
  safetyIdentifier: string;
  instructions: string;
  voice: string;
  sdp: string;
}

/**
 * A GPT-Live session's request at the relay: OpenAI's body as the installation builds it (`session`, `transport`),
 * with the session's `key`, its `maxSeconds` and the person's `safetyIdentifier`. Anything else is refused: the model
 * is GPT-Live's, the delegation the client's, the transport WebRTC.
 */
export function parseGptLiveRequest(body: unknown): GptLiveRelayRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const allowed = new Set(["key", "maxSeconds", "safetyIdentifier", "session", "transport"]);
  if (Object.keys(b).some((k) => !allowed.has(k))) return null;
  const session = b.session as Record<string, unknown> | undefined;
  const transport = b.transport as Record<string, unknown> | undefined;
  if (!session || typeof session !== "object" || !transport || typeof transport !== "object") return null;
  const sessionKeys = new Set(["model", "instructions", "audio", "delegation"]);
  if (Object.keys(session).some((k) => !sessionKeys.has(k))) return null;
  if (session.model !== undefined && session.model !== LIVE_VOICE_MODEL) return null;
  const delegation = session.delegation as { type?: unknown } | undefined;
  if (delegation !== undefined && (typeof delegation !== "object" || delegation?.type !== "client")) return null;
  const voice = (session.audio as { output?: { voice?: unknown } } | undefined)?.output?.voice;
  const { instructions } = session;
  if (typeof instructions !== "string" || !instructions.trim()) return null;
  if (instructions.length > RELAY_VOICE_LIMITS.instructionsChars) return null;
  if (typeof voice !== "string" || !/^[a-z0-9_.-]{1,40}$/i.test(voice)) return null;
  if (Object.keys(transport).some((k) => k !== "type" && k !== "sdp")) return null;
  if (transport.type !== "webrtc" || typeof transport.sdp !== "string") return null;
  if (!transport.sdp.startsWith("v=0") || transport.sdp.length > RELAY_VOICE_LIMITS.sdpChars) return null;
  if (!isUuid(b.key)) return null;
  const maxSeconds = b.maxSeconds;
  if (typeof maxSeconds !== "number" || !Number.isInteger(maxSeconds) || maxSeconds < 1) return null;
  if (typeof b.safetyIdentifier !== "string" || !/^[0-9a-f]{16,64}$/.test(b.safetyIdentifier)) return null;
  return {
    key: b.key,
    maxSeconds: Math.min(maxSeconds, RELAY_VOICE_LIMITS.maxSeconds),
    safetyIdentifier: b.safetyIdentifier,
    instructions,
    voice,
    sdp: transport.sdp,
  };
}

/** A sideband command from the installation, checked: one of the server's own, small. */
function sidebandCommand(data: string): boolean {
  if (data.length > RELAY_VOICE_LIMITS.commandBytes) return false;
  try {
    const parsed = JSON.parse(data) as { type?: unknown };
    return typeof parsed?.type === "string" && SIDEBAND_COMMANDS.has(parsed.type);
  } catch {
    return false;
  }
}

export type RelayVoice = ReturnType<typeof createRelayVoice>;

export function createRelayVoice(deps: RelayVoiceDeps) {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const retryMs = deps.retryMs ?? 2000;
  const pendingHouse = new Map<string, HouseLive>();
  const liveIds = new Set<string>();
  const gptLive = new Map<string, GptLiveWatch>();
  const charging = new Set<string>();
  let housePrice: { perMinute: number; at: number } | null = null;

  async function perMinuteOfHouse(): Promise<number> {
    if (housePrice && now() - housePrice.at < 10 * 60_000) return housePrice.perMinute;
    const catalog = await deps.media.catalog().catch(() => null);
    const listed = catalog?.calls?.[HOUSE_VOICE_ENGINE]?.creditsPerMinute;
    const perMinute = typeof listed === "number" && listed > 0 ? listed : HOUSE_DEFAULT_PER_MINUTE;
    if (catalog) housePrice = { perMinute, at: now() };
    return perMinute;
  }

  /** GPT-Live's minute in credits, at the meter's price (cost plus the margin). */
  const perMinuteOfGptLive = async () =>
    Math.max(1, Math.ceil(await deps.charges.creditsFor(60 * LIVE_VOICE_NANO_USD_PER_SECOND)));

  async function openFor(wallet: string): Promise<number> {
    const [row] = await db
      .select({ open: sql<number>`count(*)::int` })
      .from(sessions)
      .where(and(eq(sessions.wallet, wallet), isNull(sessions.endedAt)));
    return Number(row?.open ?? 0);
  }

  /** A new row by the installation's key, or null when that key was used already. */
  async function newRow(input: {
    installationId: string;
    wallet: string;
    key: string;
    service: "house-voice" | "gpt-live";
    maxSeconds: number;
  }) {
    const [row] = await db
      .insert(sessions)
      .values({ ...input, startedAt: new Date(now()) })
      .onConflictDoNothing({ target: [sessions.installationId, sessions.key] })
      .returning();
    return row ?? null;
  }

  /** Ends a row once, with its seconds; null when it had ended already. */
  async function endRow(id: string, seconds: number, costNanoUsd = 0) {
    const [row] = await db
      .update(sessions)
      .set({ endedAt: new Date(now()), seconds: Math.max(0, Math.round(seconds)), costNanoUsd })
      .where(and(eq(sessions.id, id), isNull(sessions.endedAt)))
      .returning();
    return row ?? null;
  }

  /**
   * Charges an ended row once: the house voice at its list price (`chargeCall`, by the row's own id, so the same
   * session is never charged twice whatever the installation sends), GPT-Live as a metered call (`charges.charge`).
   * Tried three times; one the wallet service didn't take waits for the sweep.
   */
  async function charge(id: string) {
    if (charging.has(id)) return;
    charging.add(id);
    try {
      const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
      if (!row?.endedAt || row.chargedAt) return;
      if (row.service === "gpt-live") {
        const cost = row.providerSessionId ? liveVoiceCost(row.seconds) : 0;
        if (cost > 0)
          await deps.charges.charge({
            wallet: row.wallet,
            service: "gpt-live",
            costNanoUsd: cost,
            key: `gpt-live:${id}`,
          });
        const credits = cost > 0 ? Math.ceil(await deps.charges.creditsFor(cost)) : 0;
        await db
          .update(sessions)
          .set({ costNanoUsd: cost, credits, chargedAt: new Date(now()) })
          .where(eq(sessions.id, id));
        return;
      }
      if (row.seconds === 0) {
        await db
          .update(sessions)
          .set({ credits: 0, chargedAt: new Date(now()) })
          .where(eq(sessions.id, id));
        return;
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt && retryMs) await new Promise((done) => setTimeout(done, attempt * retryMs));
        try {
          const charged = await deps.media.chargeCall(row.wallet, {
            idempotencyKey: `relay-voice:${row.id}`,
            engine: HOUSE_VOICE_ENGINE,
            seconds: row.seconds,
          });
          await db
            .update(sessions)
            .set({ credits: charged.credits, unpaid: charged.unpaid, chargedAt: new Date(now()) })
            .where(eq(sessions.id, id));
          deps.charges.noteBalance(row.wallet, charged.balance);
          return;
        } catch (error) {
          deps.log?.warn("wallet relay: the wallet didn't take a house voice session", {
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      charging.delete(id);
    }
  }

  const persist = (id: string, seconds: number) =>
    db
      .update(sessions)
      .set({ seconds })
      .where(and(eq(sessions.id, id), isNull(sessions.endedAt)))
      .catch(() => {});

  // ─── The house voice ───────────────────────────────────────────────────────

  /**
   * `GET voice/house`, before the socket opens: the wallet must pay a minute at the `qwen-live` price. The session is
   * written now (its key used), and waits for its socket a little while.
   */
  async function startHouse(input: {
    installationId: string;
    wallet: string;
    key: unknown;
    maxSeconds?: unknown;
  }): Promise<RelayVoiceRefusal | { ok: true; id: string }> {
    if (!deps.houseKey) return refusal(404, "service_off", "This relay has no house voice");
    if (!isUuid(input.key)) return refusal(400, "invalid_key", "A session's key is its uuid");
    const asked = Number(input.maxSeconds);
    const cap = Number.isInteger(asked) && asked > 0 ? Math.min(asked, RELAY_VOICE_LIMITS.maxSeconds) : 0;
    if (!cap) return refusal(400, "invalid_request", "maxSeconds is a whole number of seconds");
    if ((await openFor(input.wallet)) >= RELAY_VOICE_LIMITS.openPerWallet)
      return refusal(429, "too_many", "Too many voice sessions open for this workspace");
    const [perMinute, balance] = await Promise.all([perMinuteOfHouse(), deps.balance(input.wallet)]);
    if (balance === null) return refusal(503, "house_voice_unavailable", "The wallet didn't answer");
    if (balance < perMinute)
      return refusal(402, "no_credit", "The workspace's Doug Wallet has no credits for a minute", { balance });
    const paidSeconds = Math.floor((balance / perMinute) * 60);
    const maxSeconds = Math.min(cap, paidSeconds);
    const row = await newRow({
      installationId: input.installationId,
      wallet: input.wallet,
      key: input.key,
      service: "house-voice",
      maxSeconds,
    });
    if (!row) return refusal(409, "key_used", "That session's key was used already");
    const timer = unref(
      setTimeout(() => {
        if (!pendingHouse.delete(row.id)) return;
        void endRow(row.id, 0)
          .then(() => charge(row.id))
          .catch(() => {});
      }, RELAY_VOICE_LIMITS.pendingMs),
    );
    pendingHouse.set(row.id, { id: row.id, wallet: input.wallet, paidSeconds, maxSeconds, timer });
    return { ok: true, id: row.id };
  }

  /** A house voice session's socket couldn't open: nothing to pay. */
  function dropHouse(id: string) {
    const pending = pendingHouse.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingHouse.delete(id);
    void endRow(id, 0)
      .then(() => charge(id))
      .catch(() => {});
  }

  /**
   * The installation's socket opened: the model's opens with the house key, frames pass both ways untouched, and the
   * seconds in which audio crossed are counted. It ends at what the wallet pays for, at its limit, or when a side
   * closes, and is charged once. Null: no such session waiting.
   */
  function openHouse(id: string, installation: RelayPeer): RelayPipe | null {
    const pending = pendingHouse.get(id);
    pendingHouse.delete(id);
    if (!pending || !deps.houseKey) return null;
    clearTimeout(pending.timer);
    liveIds.add(id);
    let model: SidebandSocket | null = null;
    let modelOpen = false;
    let ended = false;
    let seconds = 0;
    let lastSecond = -1;
    let persistedAt = now();
    const queue: string[] = [];

    const count = (data: string) => {
      if (!audioFrame(data)) return;
      const second = Math.floor(now() / 1000);
      if (second !== lastSecond) {
        lastSecond = second;
        seconds++;
        if (now() - persistedAt >= PERSIST_EVERY_MS) {
          persistedAt = now();
          void persist(id, seconds);
        }
      }
      if (seconds >= pending.paidSeconds) end("wallet_limit");
    };

    function end(_reason: string) {
      if (ended) return;
      ended = true;
      clearTimeout(limit);
      liveIds.delete(id);
      try {
        model?.close();
      } catch {}
      try {
        installation.close();
      } catch {}
      void endRow(id, seconds)
        .then(() => charge(id))
        .catch((error) =>
          deps.log?.warn("wallet relay: a house voice session didn't settle", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    }

    const limit = unref(setTimeout(() => end("limit"), pending.maxSeconds * 1000));
    try {
      model = deps.openHouse(HOUSE_VOICE_URL, deps.houseKey, {
        open: () => {
          modelOpen = true;
          for (const frame of queue.splice(0)) model?.send(frame);
        },
        message: (data) => {
          if (ended) return;
          count(data);
          installation.send(data);
        },
        close: () => end("model_closed"),
      });
    } catch {
      end("unavailable");
      return null;
    }
    return {
      message(data) {
        if (ended || data.length > RELAY_VOICE_LIMITS.frameBytes) return;
        count(data);
        if (ended) return;
        if (modelOpen) model?.send(data);
        else if (queue.length < RELAY_VOICE_LIMITS.queuedFrames) queue.push(data);
      },
      close() {
        end("ended");
      },
    };
  }

  // ─── GPT-Live ──────────────────────────────────────────────────────────────

  async function settleGptLive(watch: GptLiveWatch) {
    if (gptLive.get(watch.providerSessionId) !== watch) return;
    gptLive.delete(watch.providerSessionId);
    liveIds.delete(watch.id);
    for (const t of watch.timers) clearTimeout(t);
    try {
      watch.upstream?.close();
    } catch {}
    for (const client of watch.clients) {
      try {
        client.close();
      } catch {}
    }
    const clock = Math.max(0, Math.round((now() - watch.startedAt) / 1000));
    const seconds = Math.min(watch.maxSeconds + 60, watch.seconds ?? clock);
    await endRow(watch.id, seconds);
    await charge(watch.id);
  }

  /**
   * `POST voice/gpt-live/sessions`: checked and pinned, refused without a minute's credits, created at OpenAI with the
   * house key, then watched here on its own sideband (whether or not the installation attaches), closed at what the
   * wallet pays for and charged when it ends. Answers what OpenAI answered, and the seconds it may run in
   * `maxSeconds` beside it.
   */
  async function createGptLive(input: {
    installationId: string;
    wallet: string;
    body: unknown;
  }): Promise<RelayVoiceRefusal | { ok: true; status: number; body: string; maxSeconds: number }> {
    if (!deps.openaiKey) return refusal(404, "service_off", "This relay has no GPT-Live");
    const asked = parseGptLiveRequest(input.body);
    if (!asked) return refusal(400, "invalid_request", "That isn't a GPT-Live session DougBot's apps open");
    if ((await openFor(input.wallet)) >= RELAY_VOICE_LIMITS.openPerWallet)
      return refusal(429, "too_many", "Too many voice sessions open for this workspace");
    const perMinute = await perMinuteOfGptLive();
    if (!(await deps.charges.canPay(input.wallet, perMinute))) {
      const balance = (await deps.balance(input.wallet)) ?? 0;
      return refusal(402, "no_credit", "The workspace's Doug Wallet has no credits for a minute", { balance });
    }
    const balance = await deps.balance(input.wallet);
    const paidSeconds = balance === null ? asked.maxSeconds : Math.floor((balance / perMinute) * 60);
    const maxSeconds = Math.max(1, Math.min(asked.maxSeconds, paidSeconds));
    const row = await newRow({
      installationId: input.installationId,
      wallet: input.wallet,
      key: asked.key,
      service: "gpt-live",
      maxSeconds,
    });
    if (!row) return refusal(409, "key_used", "That session's key was used already");
    const res = await (deps.fetch ?? fetch)(`${LIVE_VOICE_API}/live/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deps.openaiKey}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": relaySafetyId(input.installationId, asked.safetyIdentifier),
      },
      body: JSON.stringify({
        session: {
          model: LIVE_VOICE_MODEL,
          instructions: asked.instructions,
          audio: { output: { voice: asked.voice } },
          delegation: { type: "client" },
        },
        transport: { type: "webrtc", sdp: asked.sdp },
      }),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    const text = res ? await res.text().catch(() => "") : "";
    let sessionId: unknown;
    try {
      sessionId = res?.ok ? (JSON.parse(text) as { session?: { id?: unknown } }).session?.id : undefined;
    } catch {}
    if (!res?.ok || typeof sessionId !== "string") {
      // Nothing opened at OpenAI: the key may be used again (a voice it didn't know, tried with the default one).
      await db.delete(sessions).where(eq(sessions.id, row.id));
      if (!res || res.ok || res.status === 401 || res.status === 403 || res.status >= 500)
        return refusal(503, "gpt_live_unavailable", "GPT-Live didn't answer on the house key");
      return { ok: true, status: res.status, body: text.slice(0, 2000), maxSeconds };
    }
    await db.update(sessions).set({ providerSessionId: sessionId }).where(eq(sessions.id, row.id));
    const watch: GptLiveWatch = {
      id: row.id,
      providerSessionId: sessionId,
      installationId: input.installationId,
      wallet: input.wallet,
      startedAt: now(),
      maxSeconds,
      seconds: null,
      upstream: null,
      clients: new Set(),
      timers: [],
      persistedAt: now(),
    };
    gptLive.set(sessionId, watch);
    liveIds.add(row.id);
    const settle = () => void settleGptLive(watch).catch(() => {});
    // At its limit OpenAI is asked to close it; if nothing answers, the clock settles it.
    watch.timers.push(
      unref(setTimeout(() => watch.upstream?.send(JSON.stringify({ type: "session.close" })), maxSeconds * 1000)),
    );
    watch.timers.push(unref(setTimeout(settle, (maxSeconds + 30) * 1000)));
    if (deps.openSideband) {
      try {
        watch.upstream = deps.openSideband(
          `${LIVE_VOICE_API.replace(/^http/, "ws")}/live/sessions/${sessionId}/attach`,
          deps.openaiKey,
          {
            message(data) {
              let event: { type?: string; usage?: { seconds?: number } } = {};
              try {
                event = JSON.parse(data);
              } catch {}
              if (typeof event.usage?.seconds === "number") {
                watch.seconds = event.usage.seconds;
                if (now() - watch.persistedAt >= PERSIST_EVERY_MS) {
                  watch.persistedAt = now();
                  void persist(watch.id, watch.seconds);
                }
              }
              for (const client of watch.clients) client.send(data);
              if (event.type === "session.closed") settle();
            },
            close() {
              watch.upstream = null;
            },
          },
        );
      } catch {
        watch.upstream = null;
      }
    }
    return { ok: true, status: res.status, body: text, maxSeconds };
  }

  /** Whether an installation may attach to a GPT-Live session: only the one that created it, while it runs. */
  function gptLiveAttachable(installationId: string, providerSessionId: string) {
    return gptLive.get(providerSessionId)?.installationId === installationId;
  }

  /**
   * `GET voice/gpt-live/sessions/:id/attach`: the installation's sideband, piped to the relay's own. What it sends is
   * checked (the server's own commands); what OpenAI says goes to it as it is.
   */
  function attachGptLive(installationId: string, providerSessionId: string, client: RelayPeer): RelayPipe | null {
    const watch = gptLive.get(providerSessionId);
    if (!watch || watch.installationId !== installationId) return null;
    watch.clients.add(client);
    return {
      message(data) {
        if (sidebandCommand(data)) watch.upstream?.send(data);
      },
      close() {
        watch.clients.delete(client);
      },
    };
  }

  // ─── What was charged, and the sweep ──────────────────────────────────────

  /** `GET voice/sessions/:key`: only to the installation that opened it. */
  async function charged(installationId: string, key: string): Promise<RelayVoiceCharge | null> {
    if (!isUuid(key)) return null;
    const [row] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.installationId, installationId), eq(sessions.key, key)));
    if (!row) return null;
    return {
      seconds: row.seconds,
      credits: row.chargedAt ? (row.credits ?? 0) : null,
      unpaid: row.unpaid,
      ended: row.endedAt !== null,
    };
  }

  /**
   * The workers' tick: sessions a restart lost (no socket here, past their limit) ended with the seconds last written,
   * and ended ones the wallet service didn't take charged again by the same key. Never throws.
   */
  async function sweep(): Promise<number> {
    let settled = 0;
    try {
      const at = now();
      const lost = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            isNull(sessions.endedAt),
            lt(
              sessions.startedAt,
              sql`${new Date(at).toISOString()}::timestamptz - make_interval(secs => ${sessions.maxSeconds} + 120)`,
            ),
          ),
        )
        .limit(100);
      for (const { id } of lost) {
        if (liveIds.has(id) || pendingHouse.has(id)) continue;
        const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
        if (!row) continue;
        await endRow(id, Math.min(row.seconds, row.maxSeconds + 60));
        await charge(id);
        settled++;
      }
      const unpaid = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(isNotNull(sessions.endedAt), isNull(sessions.chargedAt), lt(sessions.endedAt, new Date(at - 30_000))),
        )
        .limit(100);
      for (const { id } of unpaid) {
        await charge(id);
        settled++;
      }
    } catch (error) {
      deps.log?.warn("wallet relay: the voice sweep failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return settled;
  }

  return {
    houseServed: () => Boolean(deps.houseKey),
    gptLiveServed: () => Boolean(deps.openaiKey),
    startHouse,
    dropHouse,
    openHouse,
    createGptLive,
    gptLiveAttachable,
    attachGptLive,
    charged,
    sweep,
  };
}

// ─── The installation's side ─────────────────────────────────────────────────

/** Opens a socket with headers (Bun's own option), as the relay's sockets need its credentials. */
export type DialSocket = (
  url: string,
  headers: Record<string, string>,
  on: { open?(): void; message(data: string): void; close(): void },
) => SidebandSocket;

export const bunDialSocket: DialSocket = (url, headers, on) => {
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  ws.onopen = () => on.open?.();
  ws.onmessage = (e) =>
    on.message(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
  ws.onclose = () => on.close();
  ws.onerror = () => {};
  return {
    send: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close: () => ws.close(),
  };
};

/** A socket whose address comes later (the relay's credentials are read first): sends wait until it is dialled. */
function laterSocket(
  where: Promise<{ url: string; headers: Record<string, string> }>,
  dial: DialSocket,
  on: { open?(): void; message(data: string): void; close(): void },
): SidebandSocket {
  let socket: SidebandSocket | null = null;
  let closed = false;
  const queue: string[] = [];
  where.then(
    ({ url, headers }) => {
      if (closed) return on.close();
      try {
        socket = dial(url, headers, {
          open: () => {
            for (const frame of queue.splice(0)) socket?.send(frame);
            on.open?.();
          },
          message: on.message,
          close: on.close,
        });
      } catch {
        on.close();
      }
    },
    () => on.close(),
  );
  return {
    send(data) {
      if (socket) socket.send(data);
      else if (queue.length < RELAY_VOICE_LIMITS.queuedFrames) queue.push(data);
    },
    close() {
      closed = true;
      socket?.close();
    },
  };
}

export interface RelayVoiceClient {
  /** The house voice's model socket, through the relay (`GET voice/house`); the url and key are the relay's own. */
  openHouse: OpenHouseSocket;
  /** `POST voice/gpt-live/sessions`: the relay's answer, as it came. */
  createGptLive(
    orgId: string,
    body: { key: string; maxSeconds: number; safetyIdentifier: string; session: object; transport: object },
  ): Promise<Response>;
  /** GPT-Live's sideband through the relay (`GET voice/gpt-live/sessions/:id/attach`). */
  attachGptLive(
    orgId: string,
    providerSessionId: string,
    on: { message(data: string): void; close(): void },
  ): SidebandSocket;
  /** What the relay charged for a session (`GET voice/sessions/:key`); throws when the relay didn't answer. */
  charged(orgId: string, key: string): Promise<RelayVoiceCharge | null>;
}

export function createRelayVoiceClient(relay: WalletRelayClient, dial: DialSocket = bunDialSocket): RelayVoiceClient {
  return {
    openHouse(_url, _apiKey, on, session) {
      if (!session) {
        queueMicrotask(() => on.close());
        return { send() {}, close() {} };
      }
      return laterSocket(
        relay.socket("voice/house", {
          org: session.orgId,
          query: { key: session.sessionId, maxSeconds: String(session.maxSeconds) },
        }),
        dial,
        on,
      );
    },
    createGptLive(orgId, body) {
      return relay.request("voice/gpt-live/sessions", {
        method: "POST",
        org: orgId,
        body: JSON.stringify(body),
        timeoutMs: 25_000,
      });
    },
    attachGptLive(orgId, providerSessionId, on) {
      return laterSocket(
        relay.socket(`voice/gpt-live/sessions/${encodeURIComponent(providerSessionId)}/attach`, { org: orgId }),
        dial,
        on,
      );
    },
    async charged(orgId, key) {
      const res = await relay.request(`voice/sessions/${encodeURIComponent(key)}`, { org: orgId, timeoutMs: 15_000 });
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!res.ok) throw new Error(`the wallet relay answered ${res.status}`);
      return (await res.json()) as RelayVoiceCharge;
    },
  };
}
