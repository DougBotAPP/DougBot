import type { EgressUpstream } from "./machine-protocol";

/**
 * Optional adapter for external meeting calls (docs/adr/doug-0126-meeting-bot.md).
 * Strictly unidirectional pull (`dougbot -> meeting-egress -> meeting-bot`): no webhooks,
 * no provider API keys inside the browser container, and 1 session per container worker.
 */

export const MEETING_PROTOCOL_VERSION = 1;
export const MEETING_MEDIA_VERSION = 2;

export const MEETING_MEDIA_DEFAULTS = {
  sampleRate: 24_000,
  channels: 1,
  /** 200 ms of 24 kHz mono PCM16LE = 9,600 bytes (hard cap 16 KiB per chunk). */
  pcmChunkBytes: 9_600,
  maxPcmChunkBytes: 16_384,
  maxFrameBytes: 256 * 1024,
  maxWidth: 1280,
  maxHeight: 720,
  maxFps: 10,
} as const;

export interface MeetingMediaCapabilities {
  version: 2;
  microphone: boolean;
  screen: boolean;
  screenAudio: boolean;
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
}

export interface MeetingInteractiveRequest {
  version: 2;
  microphone: boolean;
  screen: boolean;
  screenAudio: boolean;
}

export type MeetingMediaState = "starting" | "active" | "ended" | "cancelled" | "failed";

export type MeetingMediaReason =
  | "denied"
  | "unsupported"
  | "timeout"
  | "taken_over"
  | "gate_closed"
  | "buffer_full"
  | "device_lost"
  | "barge_in";

export interface MeetingMediaReceipt {
  ok: true;
  id: string;
  acceptedSeq?: number;
  queuedMs?: number;
  dropped?: boolean;
}

export interface MeetingMediaStatus {
  epoch: string;
  capabilities: MeetingMediaCapabilities;
  micEnabled: boolean;
  activeSpeechId: string | null;
  activeScreenId: string | null;
  speechQueuedMs: number;
  screenFramesReceived: number;
  /** True while a remote participant is actively speaking (real-time acoustic VAD / DOM speaker). */
  participantSpeaking?: boolean;
  /** Milliseconds elapsed since remote participant speech energy was last observed (null if none yet). */
  lastParticipantSpeechMs?: number | null;
  /** Currently active remote speaker name from DOM observation, if known. */
  activeSpeaker?: string | null;
  /** Terminal outcome of the most recently finished speech utterance on this worker (authoritative for drainPlayback). */
  lastSpeech?: { id: string; state: MeetingMediaState; reason?: MeetingMediaReason } | null;
}

export const MEETING_PLATFORMS = ["google_meet", "microsoft_teams"] as const;
export type MeetingPlatform = (typeof MEETING_PLATFORMS)[number];

/** Where a kept meeting came from: a call the bot joined, or one recorded by the browser of a person in it. */
export const MEETING_SESSION_PLATFORMS = [...MEETING_PLATFORMS, "computer"] as const;
export type MeetingSessionPlatform = (typeof MEETING_SESSION_PLATFORMS)[number];

export const MEETING_STATES = [
  "requested",
  "joining",
  "in_lobby",
  "gating",
  "live",
  "paused",
  "leaving",
  "ended",
  "interrupted",
  "failed",
] as const;
export type MeetingSessionState = (typeof MEETING_STATES)[number];

export const MEETING_TERMINAL_STATES: ReadonlySet<MeetingSessionState> = new Set(["ended", "interrupted", "failed"]);

export const MEETING_FAILURE_REASONS = [
  "captcha",
  "bot_blocked",
  "signin_required",
  "lobby_timeout",
  "denied",
  "chat_closed",
  "notice_unconfirmed",
  "chat_lost",
  "platform_changed",
  "media_unreachable",
  "egress_lost",
  "network",
  "bridge_lost",
  "worker_lost",
  "limit",
] as const;
export type MeetingFailureReason = (typeof MEETING_FAILURE_REASONS)[number];

export type MeetingSpeakerConfidence = "high" | "medium" | "low";

export interface MeetingParticipant {
  /** Platform-scoped id when readable, else null. */
  id: string | null;
  /** Sanitized single-line display name (<= 80 chars, untrusted external text). */
  name: string;
}

export interface MeetingAudioSpeakerShare {
  name: string;
  shareMs: number;
}

export type MeetingFeedEvent =
  | { seq: number; at: string; kind: "state_changed"; state: MeetingSessionState; reason?: MeetingFailureReason }
  | { seq: number; at: string; kind: "transparency_posted"; code: string }
  | { seq: number; at: string; kind: "transparency_reposted"; code: string; trigger: "late_join" | "periodic_fallback" }
  | { seq: number; at: string; kind: "participants_changed"; participants: MeetingParticipant[]; totalCount: number }
  | {
      seq: number;
      at: string;
      kind: "audio_ready";
      startMs: number;
      endMs: number;
      durationMs: number;
      contentType: string;
      speakers: MeetingAudioSpeakerShare[];
      confidence: MeetingSpeakerConfidence;
    }
  | { seq: number; at: string; kind: "stop_requested" }
  | {
      seq: number;
      at: string;
      kind: "gap_marked";
      reason: "paused" | "tab_reloaded" | "stt_failed" | "clock_drift";
      startMs: number;
      endMs: number;
    }
  | {
      seq: number;
      at: string;
      kind: "media_state";
      epoch: string;
      channel: "speech" | "screen";
      id: string;
      state: MeetingMediaState;
      reason?: MeetingMediaReason;
      /** Safe server-authored label or spoken text for transcript/UI correlation (never external untrusted text). */
      text?: string;
    }
  | { seq: number; at: string; kind: "ended"; durationSeconds: number }
  | { seq: number; at: string; kind: "failed"; reason: MeetingFailureReason; durationSeconds: number };

export interface MeetingWorkerHealth {
  workerId: string;
  workerUrl: string;
  protocolVersion: number;
  bootId: string;
  busy: boolean;
  activeSessionId: string | null;
  platforms: MeetingPlatform[];
  /** Whether its bot enters Google Meet with an account of its own; false: as a guest, which Meet often turns down. */
  account?: boolean;
  /** Negotiated V2 live assistant media capabilities (virtual mic + screen share); absent on listen-only V1 workers. */
  media?: MeetingMediaCapabilities;
}

export interface MeetingTunnelRequest {
  sessionId: string;
  mode: "direct" | "strict_upstream";
  proxyUser: string;
  proxyPass: string;
  ttlSec: number;
  upstream?: EgressUpstream | null;
}

export interface MeetingStartRequest {
  sessionId: string;
  platform: MeetingPlatform;
  meetingUrl: string;
  displayName: string;
  transparencyNotice: string;
  sessionCode: string;
  lobbyTimeoutSec: number;
  maxDurationSec: number;
  emptyRoomTimeoutSec: number;
  proxyUser: string;
  proxyPass: string;
  useLogoCamera?: boolean;
  /** Optional V2 interactive assistant capabilities requested for this call (voice + screen share). */
  interactive?: MeetingInteractiveRequest;
}

/** Who asks for a call, for a bridge that may hand it to DougBot's own bot (addendum 2026-12-15, "DougBot's bot"). */
export interface MeetingRoute {
  orgId: string;
  /** Whether this workspace lets a Google Meet call go through DougBot's site. */
  relay: boolean;
  /** Only a worker that holds a Google sign-in will do: a guest is what the caller already has. */
  signedIn?: boolean;
}

export interface MeetingStartResult {
  workerId: string;
  workerUrl: string;
  bootId: string;
  state: MeetingSessionState;
  /** Present when V2 interactive media was negotiated with the worker. */
  media?: MeetingMediaCapabilities;
  /** Monotonic per-call media epoch validated on every V2 media mutation. */
  epoch?: string;
}

export interface MeetingFeedResponse {
  bootId: string;
  state: MeetingSessionState;
  events: MeetingFeedEvent[];
}

export interface MeetingAudioChunk {
  bytes: Uint8Array;
  contentType: string;
}

export class MeetingBridgeError extends Error {
  constructor(
    readonly code:
      | "unavailable"
      | "busy"
      | "not_found"
      | "protocol_mismatch"
      | "auth"
      | "stale"
      | "oversized"
      | "backpressure"
      | "unsupported"
      | "failed",
    message: string,
  ) {
    super(message);
    this.name = "MeetingBridgeError";
  }
}

export interface MeetingMediaAuthHeaders {
  bootId: string;
  epoch: string;
}

/** Optional V2 interactive media control surface (virtual microphone + live screen presentation). */
export interface MeetingMediaBridge {
  startSpeech(
    workerUrl: string,
    sessionId: string,
    turnId: string,
    opts: MeetingMediaAuthHeaders & { sampleRate?: number; channels?: number; text?: string },
  ): Promise<MeetingMediaReceipt>;
  pushSpeechPcm(
    workerUrl: string,
    sessionId: string,
    turnId: string,
    seq: number,
    pcm: Uint8Array,
    opts: MeetingMediaAuthHeaders & { final?: boolean },
  ): Promise<MeetingMediaReceipt>;
  stopSpeech(workerUrl: string, sessionId: string, turnId: string, opts: MeetingMediaAuthHeaders): Promise<void>;
  startScreen(
    workerUrl: string,
    sessionId: string,
    shareId: string,
    opts: MeetingMediaAuthHeaders & {
      width?: number;
      height?: number;
      fps?: number;
      audio?: boolean;
      /** Hot-swap into the active presentation without tearing down the call's screen share. */
      replace?: boolean;
      label?: string;
    },
  ): Promise<MeetingMediaReceipt>;
  pushScreenFrame(
    workerUrl: string,
    sessionId: string,
    shareId: string,
    seq: number,
    jpeg: Uint8Array,
    opts: MeetingMediaAuthHeaders & { ptsMs?: number },
  ): Promise<MeetingMediaReceipt>;
  pushScreenPcm(
    workerUrl: string,
    sessionId: string,
    shareId: string,
    seq: number,
    pcm: Uint8Array,
    opts: MeetingMediaAuthHeaders & { ptsMs?: number },
  ): Promise<MeetingMediaReceipt>;
  stopScreen(workerUrl: string, sessionId: string, shareId: string, opts: MeetingMediaAuthHeaders): Promise<void>;
  mediaStatus(workerUrl: string, sessionId: string): Promise<MeetingMediaStatus>;
}

export interface MeetingBridge {
  readonly name: string;
  /**
   * DougBot's bot for the Google Meet calls of a server whose own has no account (docs/adr/doug-0126-meeting-bot.md):
   * present on an installation that reaches DougBot's relay. `offered` reads from memory, never waiting on a relay
   * that is away. `alone`: this server runs no bot of its own.
   */
  readonly relay?: {
    readonly alone: boolean;
    offered(): Promise<boolean>;
    offeredInteractive?(): Promise<boolean>;
  };
  /** Optional V2 live media transport (speech injection + screen presentation) on workers that advertise it. */
  readonly media?: MeetingMediaBridge;
  /** Lists configured worker endpoints' health. Unreachable workers are omitted rather than throwing. */
  health(): Promise<MeetingWorkerHealth[]>;
  /**
   * Provisions the per-session egress tunnel and creates the session atomically on the first free worker
   * (`PUT /v1/sessions/:id`; a 409 busy worker advances to the next configured worker).
   */
  startSession(
    tunnel: MeetingTunnelRequest,
    session: MeetingStartRequest,
    route?: MeetingRoute,
  ): Promise<MeetingStartResult>;
  /** Long-polls events after `afterSeq` on the worker bound to `workerUrl`. */
  pullFeed(workerUrl: string, sessionId: string, afterSeq: number, waitSec?: number): Promise<MeetingFeedResponse>;
  /** Downloads one WebM/Opus audio chunk referenced by an `audio_ready` event. */
  fetchAudio(workerUrl: string, sessionId: string, seq: number): Promise<MeetingAudioChunk>;
  /** Confirms persistence up to `seq`, allowing the sidecar to free its tmpfs buffer. */
  ack(workerUrl: string, sessionId: string, seq: number): Promise<void>;
  /** Requests a graceful exit and final flush. */
  leave(workerUrl: string, sessionId: string): Promise<void>;
  /** Cleans up any remaining sidecar state and tears down the egress tunnel. */
  cleanup(workerUrl: string, sessionId: string): Promise<void>;
}

function parseMediaCapabilities(raw: unknown): MeetingMediaCapabilities | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== MEETING_MEDIA_VERSION) return undefined;
  return {
    version: 2,
    microphone: obj.microphone === true,
    screen: obj.screen === true,
    screenAudio: obj.screenAudio === true,
    maxWidth: typeof obj.maxWidth === "number" && obj.maxWidth > 0 ? obj.maxWidth : MEETING_MEDIA_DEFAULTS.maxWidth,
    maxHeight:
      typeof obj.maxHeight === "number" && obj.maxHeight > 0 ? obj.maxHeight : MEETING_MEDIA_DEFAULTS.maxHeight,
    maxFps: typeof obj.maxFps === "number" && obj.maxFps > 0 ? obj.maxFps : MEETING_MEDIA_DEFAULTS.maxFps,
  };
}

function mapMediaHttpError(status: number, context: string): MeetingBridgeError {
  if (status === 401 || status === 403) return new MeetingBridgeError("auth", `${context} auth failed.`);
  if (status === 404) return new MeetingBridgeError("not_found", `${context} not found.`);
  if (status === 409) return new MeetingBridgeError("stale", `${context} rejected as stale or unavailable.`);
  if (status === 413) return new MeetingBridgeError("oversized", `${context} payload too large.`);
  if (status === 415) return new MeetingBridgeError("unsupported", `${context} unsupported media type.`);
  if (status === 429) return new MeetingBridgeError("backpressure", `${context} buffer full.`);
  if (status === 502 || status === 503 || status === 504)
    return new MeetingBridgeError("unavailable", `${context} worker unavailable (${status}).`);
  return new MeetingBridgeError("failed", `${context} returned ${status}.`);
}

/**
 * HTTP client for the self-hosted `(meeting-egress, meeting-bot)` pair pool (ADR doug-0126).
 * `workerUrls` accepts one or more comma-separated base URLs (`http://meeting-egress:8090`).
 */
const PROBE_CACHE_TTL_MS = 1_500;

function drain(res: Response | null | undefined): void {
  void res?.body?.cancel().catch(() => {});
}

export function createHttpMeetingBridge(options: {
  workerUrls: string[];
  apiKey: string;
  fetch?: typeof fetch;
}): MeetingBridge {
  const http = options.fetch ?? fetch;
  const urls = options.workerUrls.map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean);
  const normalizedUrls = new Map<string, string>();
  for (const u of urls) normalizedUrls.set(u, u);
  const normalizeBase = (workerUrl: string): string => {
    let base = normalizedUrls.get(workerUrl);
    if (base === undefined) {
      base = workerUrl.replace(/\/+$/, "");
      if (normalizedUrls.size < 64) normalizedUrls.set(workerUrl, base);
    }
    return base;
  };
  const authorization = `Bearer ${options.apiKey}`;
  const baseHeaders: Record<string, string> = { authorization };
  const jsonHeaders: Record<string, string> = { authorization, "content-type": "application/json" };
  const mediaHeaders = (auth: MeetingMediaAuthHeaders, contentType?: string): Record<string, string> =>
    contentType
      ? {
          authorization,
          "x-meeting-boot-id": auth.bootId,
          "x-meeting-epoch": auth.epoch,
          "content-type": contentType,
        }
      : {
          authorization,
          "x-meeting-boot-id": auth.bootId,
          "x-meeting-epoch": auth.epoch,
        };
  const probeCache = new Map<string, { value: MeetingWorkerHealth; expiresAt: number }>();

  const deleteTunnel = (base: string, sessionId: string) =>
    http(`${base}/v1/tunnels/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: baseHeaders,
      signal: AbortSignal.timeout(5_000),
    })
      .then((res) => drain(res))
      .catch(() => {});

  async function probeWorker(workerUrl: string): Promise<MeetingWorkerHealth | null> {
    const cached = probeCache.get(workerUrl);
    if (cached && Date.now() < cached.expiresAt) return cached.value;
    try {
      const res = await http(`${workerUrl}/health`, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        drain(res);
        probeCache.delete(workerUrl);
        return null;
      }
      const body = (await res.json()) as {
        protocolVersion?: number;
        workerId?: string;
        bootId?: string;
        busy?: boolean;
        activeSessionId?: string | null;
        platforms?: string[];
        account?: boolean;
        media?: unknown;
      };
      if (typeof body.protocolVersion !== "number" || typeof body.bootId !== "string") {
        probeCache.delete(workerUrl);
        return null;
      }
      const media = parseMediaCapabilities(body.media);
      const value: MeetingWorkerHealth = {
        workerId: body.workerId || workerUrl,
        workerUrl,
        protocolVersion: body.protocolVersion,
        bootId: body.bootId,
        busy: Boolean(body.busy),
        activeSessionId: body.activeSessionId ?? null,
        platforms: (Array.isArray(body.platforms) ? body.platforms : []).filter((p): p is MeetingPlatform =>
          (MEETING_PLATFORMS as readonly string[]).includes(p),
        ),
        account: body.account === true,
        ...(media ? { media } : {}),
      };
      probeCache.set(workerUrl, { value, expiresAt: Date.now() + PROBE_CACHE_TTL_MS });
      return value;
    } catch {
      probeCache.delete(workerUrl);
      return null;
    }
  }

  const media: MeetingMediaBridge = {
    async startSpeech(workerUrl, sessionId, turnId, opts) {
      const base = normalizeBase(workerUrl);
      const res = await http(
        `${base}/v2/sessions/${encodeURIComponent(sessionId)}/speech/${encodeURIComponent(turnId)}`,
        {
          method: "PUT",
          headers: mediaHeaders(opts, "application/json"),
          body: JSON.stringify({
            sampleRate: opts.sampleRate ?? MEETING_MEDIA_DEFAULTS.sampleRate,
            channels: opts.channels ?? MEETING_MEDIA_DEFAULTS.channels,
            ...(opts.text ? { text: opts.text.slice(0, 1000) } : {}),
          }),
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!res.ok) {
        drain(res);
        throw mapMediaHttpError(res.status, "Meeting startSpeech");
      }
      return (await res.json()) as MeetingMediaReceipt;
    },

    async pushSpeechPcm(workerUrl, sessionId, turnId, seq, pcm, opts) {
      const base = normalizeBase(workerUrl);
      const finalFlag = opts.final ? "1" : "0";
      const res = await http(
        `${base}/v2/sessions/${encodeURIComponent(sessionId)}/speech/${encodeURIComponent(turnId)}/pcm/${seq}?final=${finalFlag}`,
        {
          method: "PUT",
          headers: mediaHeaders(opts, "application/octet-stream"),
          body: pcm as Uint8Array<ArrayBuffer>,
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (!res.ok) {
        drain(res);
        throw mapMediaHttpError(res.status, "Meeting pushSpeechPcm");
      }
      return (await res.json()) as MeetingMediaReceipt;
    },

    async stopSpeech(workerUrl, sessionId, turnId, opts) {
      const base = normalizeBase(workerUrl);
      const res = await http(
        `${base}/v2/sessions/${encodeURIComponent(sessionId)}/speech/${encodeURIComponent(turnId)}`,
        {
          method: "DELETE",
          headers: mediaHeaders(opts),
          signal: AbortSignal.timeout(3_000),
        },
      );
      drain(res);
      if (!res.ok && res.status !== 404 && res.status !== 409) {
        throw mapMediaHttpError(res.status, "Meeting stopSpeech");
      }
    },

    async startScreen(workerUrl, sessionId, shareId, opts) {
      const base = normalizeBase(workerUrl);
      const res = await http(
        `${base}/v2/sessions/${encodeURIComponent(sessionId)}/screen/${encodeURIComponent(shareId)}`,
        {
          method: "PUT",
          headers: mediaHeaders(opts, "application/json"),
          body: JSON.stringify({
            width: opts.width ?? MEETING_MEDIA_DEFAULTS.maxWidth,
            height: opts.height ?? MEETING_MEDIA_DEFAULTS.maxHeight,
            fps: opts.fps ?? MEETING_MEDIA_DEFAULTS.maxFps,
            audio: Boolean(opts.audio),
            ...(opts.replace ? { replace: true } : {}),
            ...(opts.label ? { label: opts.label.slice(0, 120) } : {}),
          }),
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!res.ok) {
        drain(res);
        throw mapMediaHttpError(res.status, "Meeting startScreen");
      }
      return (await res.json()) as MeetingMediaReceipt;
    },

    async pushScreenFrame(workerUrl, sessionId, shareId, seq, jpeg, opts) {
      const base = normalizeBase(workerUrl);
      const qs = opts.ptsMs !== undefined ? `?ptsMs=${Math.max(0, Math.floor(opts.ptsMs))}` : "";
      const res = await http(
        `${base}/v2/sessions/${encodeURIComponent(sessionId)}/screen/${encodeURIComponent(shareId)}/frame/${seq}${qs}`,
        {
          method: "PUT",
          headers: mediaHeaders(opts, "image/jpeg"),
          body: jpeg as Uint8Array<ArrayBuffer>,
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (!res.ok) {
        drain(res);
        throw mapMediaHttpError(res.status, "Meeting pushScreenFrame");
      }
      return (await res.json()) as MeetingMediaReceipt;
    },

    async pushScreenPcm(workerUrl, sessionId, shareId, seq, pcm, opts) {
      const base = normalizeBase(workerUrl);
      const qs = opts.ptsMs !== undefined ? `?ptsMs=${Math.max(0, Math.floor(opts.ptsMs))}` : "";
      const res = await http(
        `${base}/v2/sessions/${encodeURIComponent(sessionId)}/screen/${encodeURIComponent(shareId)}/pcm/${seq}${qs}`,
        {
          method: "PUT",
          headers: mediaHeaders(opts, "application/octet-stream"),
          body: pcm as Uint8Array<ArrayBuffer>,
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (!res.ok) {
        drain(res);
        throw mapMediaHttpError(res.status, "Meeting pushScreenPcm");
      }
      return (await res.json()) as MeetingMediaReceipt;
    },

    async stopScreen(workerUrl, sessionId, shareId, opts) {
      const base = normalizeBase(workerUrl);
      const res = await http(
        `${base}/v2/sessions/${encodeURIComponent(sessionId)}/screen/${encodeURIComponent(shareId)}`,
        {
          method: "DELETE",
          headers: mediaHeaders(opts),
          signal: AbortSignal.timeout(3_000),
        },
      );
      drain(res);
      if (!res.ok && res.status !== 404 && res.status !== 409) {
        throw mapMediaHttpError(res.status, "Meeting stopScreen");
      }
    },

    async mediaStatus(workerUrl, sessionId) {
      const base = normalizeBase(workerUrl);
      const res = await http(`${base}/v2/sessions/${encodeURIComponent(sessionId)}/media`, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) {
        drain(res);
        throw mapMediaHttpError(res.status, "Meeting mediaStatus");
      }
      return (await res.json()) as MeetingMediaStatus;
    },
  };

  return {
    name: "http-meeting-bridge",
    media,
    async health() {
      const results = await Promise.all(urls.map(probeWorker));
      return results.filter((r): r is MeetingWorkerHealth => r !== null);
    },

    async startSession(tunnel, session, route) {
      if (urls.length === 0) {
        throw new MeetingBridgeError("unavailable", "No meeting worker configured.");
      }
      const probed = await Promise.all(urls.map(async (u) => ({ url: u, health: await probeWorker(u) })));
      // Prefer healthy non-busy workers matching protocolVersion first; try remaining reachable workers if needed.
      // For Google Meet, one with an account before a guest.
      const guest = (h: MeetingWorkerHealth) => Number(session.platform === "google_meet" && !h.account);
      const candidates = probed
        .filter((p) => p.health !== null)
        .sort((a, b) => Number(a.health!.busy) - Number(b.health!.busy) || guest(a.health!) - guest(b.health!));

      if (candidates.length === 0) {
        throw new MeetingBridgeError("unavailable", "No meeting worker answered /health.");
      }

      let sawBusy = false;
      let sawUnsupported = false;
      if (route?.signedIn) {
        const signedIn = candidates.filter((p) => p.health!.account);
        if (signedIn.length < candidates.length) sawBusy = true;
        candidates.splice(0, candidates.length, ...signedIn);
      }
      if (session.interactive) {
        const supportsV2 = candidates.filter((p) => {
          const m = p.health!.media;
          if (!m || m.version !== MEETING_MEDIA_VERSION) return false;
          if (session.interactive!.microphone && !m.microphone) return false;
          if (session.interactive!.screen && !m.screen) return false;
          return true;
        });
        if (supportsV2.length < candidates.length) sawUnsupported = true;
        candidates.splice(0, candidates.length, ...supportsV2);
      }
      let sawProtocolMismatch = false;
      for (const candidate of candidates) {
        const h = candidate.health!;
        if (h.protocolVersion !== MEETING_PROTOCOL_VERSION) {
          sawProtocolMismatch = true;
          continue;
        }
        const tunnelRes = await http(`${candidate.url}/v1/tunnels/${encodeURIComponent(tunnel.sessionId)}`, {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify(tunnel),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        drain(tunnelRes);
        if (!tunnelRes?.ok) {
          probeCache.delete(candidate.url);
          if (tunnelRes?.status === 401 || tunnelRes?.status === 403) {
            throw new MeetingBridgeError("auth", "Meeting egress rejected MEETING_BRIDGE_KEY.");
          }
          continue;
        }

        const startRes = await http(`${candidate.url}/v1/sessions/${encodeURIComponent(session.sessionId)}`, {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify(session),
          signal: AbortSignal.timeout(15_000),
        }).catch(() => null);

        if (startRes?.status === 409) {
          drain(startRes);
          probeCache.delete(candidate.url);
          sawBusy = true;
          void deleteTunnel(candidate.url, tunnel.sessionId);
          continue;
        }
        if (!startRes?.ok) {
          drain(startRes);
          probeCache.delete(candidate.url);
          void deleteTunnel(candidate.url, tunnel.sessionId);
          if (startRes?.status === 401 || startRes?.status === 403) {
            throw new MeetingBridgeError("auth", "Meeting worker rejected MEETING_BRIDGE_KEY.");
          }
          continue;
        }

        probeCache.delete(candidate.url);
        const body = (await startRes.json()) as {
          workerId?: string;
          bootId?: string;
          state?: MeetingSessionState;
          media?: unknown;
          epoch?: string;
        };
        const negotiatedMedia = parseMediaCapabilities(body.media) ?? h.media;
        return {
          workerId: body.workerId || h.workerId,
          workerUrl: candidate.url,
          bootId: body.bootId || h.bootId,
          state: body.state || "joining",
          ...(negotiatedMedia ? { media: negotiatedMedia } : {}),
          ...(typeof body.epoch === "string" && body.epoch ? { epoch: body.epoch } : {}),
        };
      }

      if (sawBusy) {
        throw new MeetingBridgeError("busy", "Every meeting worker is currently running another call.");
      }
      if (sawUnsupported) {
        throw new MeetingBridgeError(
          "unsupported",
          "No connected meeting worker supports interactive voice and screen sharing (media v2).",
        );
      }
      if (sawProtocolMismatch) {
        throw new MeetingBridgeError(
          "protocol_mismatch",
          `Meeting worker protocolVersion does not match expected v${MEETING_PROTOCOL_VERSION}.`,
        );
      }
      throw new MeetingBridgeError("failed", "Could not start the meeting session on any worker.");
    },

    async pullFeed(workerUrl, sessionId, afterSeq, waitSec = 20) {
      const base = normalizeBase(workerUrl);
      const res = await http(
        `${base}/v1/sessions/${encodeURIComponent(sessionId)}/feed?after=${afterSeq}&wait=${waitSec}`,
        {
          headers: baseHeaders,
          signal: AbortSignal.timeout((waitSec + 10) * 1000),
        },
      );
      if (!res.ok) {
        drain(res);
        if (res.status === 404) throw new MeetingBridgeError("not_found", "Meeting session not found on worker.");
        if (res.status === 401 || res.status === 403)
          throw new MeetingBridgeError("auth", "Meeting worker auth failed.");
        throw new MeetingBridgeError("failed", `Meeting feed returned ${res.status}.`);
      }
      return (await res.json()) as MeetingFeedResponse;
    },

    async fetchAudio(workerUrl, sessionId, seq) {
      const base = normalizeBase(workerUrl);
      const res = await http(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/audio/${seq}`, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        drain(res);
        if (res.status === 404) throw new MeetingBridgeError("not_found", `Audio chunk ${seq} not found.`);
        throw new MeetingBridgeError("failed", `Audio chunk fetch returned ${res.status}.`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const contentType = res.headers.get("content-type") || "audio/webm";
      return { bytes, contentType };
    },

    async ack(workerUrl, sessionId, seq) {
      const base = normalizeBase(workerUrl);
      const res = await http(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/ack`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ seq }),
        signal: AbortSignal.timeout(10_000),
      });
      drain(res);
      if (!res.ok && res.status !== 404) {
        throw new MeetingBridgeError("failed", `Meeting ack returned ${res.status}.`);
      }
    },

    async leave(workerUrl, sessionId) {
      const base = normalizeBase(workerUrl);
      probeCache.delete(base);
      const res = await http(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/leave`, {
        method: "POST",
        headers: baseHeaders,
        signal: AbortSignal.timeout(10_000),
      });
      drain(res);
      if (!res.ok && res.status !== 404) {
        throw new MeetingBridgeError("failed", `Meeting leave returned ${res.status}.`);
      }
    },

    async cleanup(workerUrl, sessionId) {
      const base = normalizeBase(workerUrl);
      probeCache.delete(base);
      await Promise.all([
        http(`${base}/v1/sessions/${encodeURIComponent(sessionId)}`, {
          method: "DELETE",
          headers: baseHeaders,
          signal: AbortSignal.timeout(5_000),
        })
          .then((res) => drain(res))
          .catch(() => {}),
        deleteTunnel(base, sessionId),
      ]);
    },
  };
}

/** In-memory fake `MeetingBridge` for PGlite unit and integration tests (no Docker, no network). */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type FakeMeetingEventInput = DistributiveOmit<MeetingFeedEvent, "seq" | "at"> & { audio?: Uint8Array };

export interface FakeSpeechTurnRecord {
  sessionId: string;
  turnId: string;
  sampleRate: number;
  channels: number;
  text?: string;
  pcmChunks: Array<{ seq: number; bytes: Uint8Array; final: boolean }>;
  stopped: boolean;
}

export interface FakeScreenShareRecord {
  sessionId: string;
  shareId: string;
  width: number;
  height: number;
  fps: number;
  audio: boolean;
  label?: string;
  frames: Array<{ seq: number; bytes: Uint8Array; ptsMs?: number }>;
  pcmChunks: Array<{ seq: number; bytes: Uint8Array; ptsMs?: number }>;
  stopped: boolean;
}

export interface FakeMeetingBridge extends MeetingBridge {
  readonly tunnels: Map<string, MeetingTunnelRequest>;
  readonly started: Map<string, MeetingStartRequest>;
  readonly ackedSeq: Map<string, number>;
  readonly leaveCalls: string[];
  readonly cleanupCalls: string[];
  readonly speechTurns: FakeSpeechTurnRecord[];
  readonly screenShares: FakeScreenShareRecord[];
  readonly epochs: Map<string, string>;
  pushEvent(sessionId: string, event: FakeMeetingEventInput): number;
  setBootId(bootId: string): void;
  setBusy(busy: boolean): void;
  /** Whether its bot has an account (`MeetingWorkerHealth.account`). */
  setAccount(account: boolean): void;
  /** Override V2 media capabilities advertised by the fake worker (null simulates a listen-only V1 worker). */
  setMediaCapabilities(caps: MeetingMediaCapabilities | null): void;
  /** Simulate a remote participant speaking or staying silent (tests floor-wait and barge-in). */
  setParticipantSpeaking(
    sessionId: string,
    speaking: boolean,
    opts?: { silenceMs?: number; speaker?: string | null },
  ): void;
  /** Simulate a remote participant interrupting Doug mid-utterance (emits media_state cancelled/barge_in). */
  triggerBargeIn(sessionId: string): boolean;
  /** Simulate Chrome tab reload / media epoch rotation on the fake worker. */
  rotateEpoch(sessionId: string, epoch: string): void;
}

export function createFakeMeetingBridge(
  options: {
    workerId?: string;
    workerUrl?: string;
    bootId?: string;
    platforms?: MeetingPlatform[];
    media?: MeetingMediaCapabilities | null;
  } = {},
): FakeMeetingBridge {
  const workerId = options.workerId ?? "fake-worker-1";
  const workerUrl = options.workerUrl ?? "http://fake-meeting-egress:8090";
  const platforms = options.platforms ?? ["google_meet", "microsoft_teams"];
  let bootId = options.bootId ?? "boot-1";
  let forcedBusy = false;
  let account = false;
  let mediaCaps: MeetingMediaCapabilities | null =
    options.media === undefined
      ? {
          version: 2,
          microphone: true,
          screen: true,
          screenAudio: true,
          maxWidth: MEETING_MEDIA_DEFAULTS.maxWidth,
          maxHeight: MEETING_MEDIA_DEFAULTS.maxHeight,
          maxFps: MEETING_MEDIA_DEFAULTS.maxFps,
        }
      : options.media;

  const tunnels = new Map<string, MeetingTunnelRequest>();
  const started = new Map<string, MeetingStartRequest>();
  const states = new Map<string, MeetingSessionState>();
  const eventsBySession = new Map<string, MeetingFeedEvent[]>();
  const audioByKey = new Map<string, MeetingAudioChunk>();
  const ackedSeq = new Map<string, number>();
  const leaveCalls: string[] = [];
  const cleanupCalls: string[] = [];
  const speechTurns: FakeSpeechTurnRecord[] = [];
  const screenShares: FakeScreenShareRecord[] = [];
  const epochs = new Map<string, string>();
  const activeSpeechBySession = new Map<string, string | null>();
  const lastSpeechBySession = new Map<string, { id: string; state: MeetingMediaState; reason?: MeetingMediaReason }>();
  const activeScreenBySession = new Map<string, string | null>();
  const participantFloorBySession = new Map<
    string,
    { speaking: boolean; silenceMs: number | null; speaker: string | null }
  >();
  let activeSessionId: string | null = null;
  let epochSeq = 0;

  const checkMediaAuth = (sessionId: string, opts: MeetingMediaAuthHeaders) => {
    if (!mediaCaps) throw new MeetingBridgeError("unsupported", "Fake worker does not support media v2.");
    if (!states.has(sessionId)) throw new MeetingBridgeError("not_found", "Session not found.");
    const st = states.get(sessionId)!;
    if (MEETING_TERMINAL_STATES.has(st) || st === "leaving") {
      throw new MeetingBridgeError("stale", "Session is ending or ended.");
    }
    if (opts.bootId !== bootId || opts.epoch !== epochs.get(sessionId)) {
      throw new MeetingBridgeError("stale", "Stale bootId or epoch.");
    }
  };

  const media: MeetingMediaBridge = {
    async startSpeech(_workerUrl, sessionId, turnId, opts) {
      checkMediaAuth(sessionId, opts);
      let rec = speechTurns.find((t) => t.sessionId === sessionId && t.turnId === turnId);
      if (!rec) {
        rec = {
          sessionId,
          turnId,
          sampleRate: opts.sampleRate ?? MEETING_MEDIA_DEFAULTS.sampleRate,
          channels: opts.channels ?? MEETING_MEDIA_DEFAULTS.channels,
          text: opts.text,
          pcmChunks: [],
          stopped: false,
        };
        speechTurns.push(rec);
        activeSpeechBySession.set(sessionId, turnId);
        bridge.pushEvent(sessionId, {
          kind: "media_state",
          epoch: opts.epoch,
          channel: "speech",
          id: turnId,
          state: "active",
          ...(opts.text ? { text: opts.text } : {}),
        });
      }
      return { ok: true, id: turnId, queuedMs: 0 };
    },

    async pushSpeechPcm(_workerUrl, sessionId, turnId, seq, pcm, opts) {
      checkMediaAuth(sessionId, opts);
      const rec = speechTurns.find((t) => t.sessionId === sessionId && t.turnId === turnId);
      if (!rec) throw new MeetingBridgeError("not_found", "Speech turn not found.");
      if (rec.stopped) throw new MeetingBridgeError("stale", "Speech turn already cancelled.");
      if (pcm.byteLength > MEETING_MEDIA_DEFAULTS.maxPcmChunkBytes) {
        throw new MeetingBridgeError("oversized", "PCM chunk too large.");
      }
      if (!rec.pcmChunks.some((c) => c.seq === seq)) {
        rec.pcmChunks.push({ seq, bytes: new Uint8Array(pcm), final: Boolean(opts.final) });
      }
      if (opts.final) {
        if (activeSpeechBySession.get(sessionId) === turnId) activeSpeechBySession.set(sessionId, null);
        lastSpeechBySession.set(sessionId, { id: turnId, state: "ended" });
        bridge.pushEvent(sessionId, {
          kind: "media_state",
          epoch: opts.epoch,
          channel: "speech",
          id: turnId,
          state: "ended",
          ...(rec.text ? { text: rec.text } : {}),
        });
      }
      return { ok: true, id: turnId, acceptedSeq: seq, queuedMs: Math.round((pcm.byteLength / 48) * 1) };
    },

    async stopSpeech(_workerUrl, sessionId, turnId, opts) {
      checkMediaAuth(sessionId, opts);
      const rec = speechTurns.find((t) => t.sessionId === sessionId && t.turnId === turnId);
      if (rec && !rec.stopped) {
        rec.stopped = true;
        if (activeSpeechBySession.get(sessionId) === turnId) activeSpeechBySession.set(sessionId, null);
        lastSpeechBySession.set(sessionId, { id: turnId, state: "cancelled" });
        bridge.pushEvent(sessionId, {
          kind: "media_state",
          epoch: opts.epoch,
          channel: "speech",
          id: turnId,
          state: "cancelled",
        });
      }
    },

    async startScreen(_workerUrl, sessionId, shareId, opts) {
      checkMediaAuth(sessionId, opts);
      let rec = screenShares.find((s) => s.sessionId === sessionId && s.shareId === shareId);
      if (!rec) {
        if (opts.replace) {
          const prevId = activeScreenBySession.get(sessionId);
          const prev = prevId ? screenShares.find((s) => s.sessionId === sessionId && s.shareId === prevId) : null;
          if (prev && !prev.stopped) {
            prev.stopped = true;
            bridge.pushEvent(sessionId, {
              kind: "media_state",
              epoch: opts.epoch,
              channel: "screen",
              id: prev.shareId,
              state: "ended",
            });
          }
        }
        rec = {
          sessionId,
          shareId,
          width: opts.width ?? MEETING_MEDIA_DEFAULTS.maxWidth,
          height: opts.height ?? MEETING_MEDIA_DEFAULTS.maxHeight,
          fps: opts.fps ?? MEETING_MEDIA_DEFAULTS.maxFps,
          audio: Boolean(opts.audio),
          label: opts.label,
          frames: [],
          pcmChunks: [],
          stopped: false,
        };
        screenShares.push(rec);
        activeScreenBySession.set(sessionId, shareId);
        bridge.pushEvent(sessionId, {
          kind: "media_state",
          epoch: opts.epoch,
          channel: "screen",
          id: shareId,
          state: "active",
          ...(opts.label ? { text: opts.label } : {}),
        });
      }
      return { ok: true, id: shareId };
    },

    async pushScreenFrame(_workerUrl, sessionId, shareId, seq, jpeg, opts) {
      checkMediaAuth(sessionId, opts);
      const rec = screenShares.find((s) => s.sessionId === sessionId && s.shareId === shareId);
      if (!rec) throw new MeetingBridgeError("not_found", "Screen share not found.");
      if (rec.stopped) throw new MeetingBridgeError("stale", "Screen share already stopped.");
      if (jpeg.byteLength > MEETING_MEDIA_DEFAULTS.maxFrameBytes) {
        throw new MeetingBridgeError("oversized", "Screen frame too large.");
      }
      if (!rec.frames.some((f) => f.seq === seq)) {
        rec.frames.push({ seq, bytes: new Uint8Array(jpeg), ptsMs: opts.ptsMs });
      }
      return { ok: true, id: shareId, acceptedSeq: seq };
    },

    async pushScreenPcm(_workerUrl, sessionId, shareId, seq, pcm, opts) {
      checkMediaAuth(sessionId, opts);
      const rec = screenShares.find((s) => s.sessionId === sessionId && s.shareId === shareId);
      if (!rec) throw new MeetingBridgeError("not_found", "Screen share not found.");
      if (rec.stopped) throw new MeetingBridgeError("stale", "Screen share already stopped.");
      if (pcm.byteLength > MEETING_MEDIA_DEFAULTS.maxPcmChunkBytes) {
        throw new MeetingBridgeError("oversized", "Screen PCM chunk too large.");
      }
      if (!rec.pcmChunks.some((c) => c.seq === seq)) {
        rec.pcmChunks.push({ seq, bytes: new Uint8Array(pcm), ptsMs: opts.ptsMs });
      }
      return { ok: true, id: shareId, acceptedSeq: seq };
    },

    async stopScreen(_workerUrl, sessionId, shareId, opts) {
      checkMediaAuth(sessionId, opts);
      const rec = screenShares.find((s) => s.sessionId === sessionId && s.shareId === shareId);
      if (rec && !rec.stopped) {
        rec.stopped = true;
        if (activeScreenBySession.get(sessionId) === shareId) activeScreenBySession.set(sessionId, null);
        bridge.pushEvent(sessionId, {
          kind: "media_state",
          epoch: opts.epoch,
          channel: "screen",
          id: shareId,
          state: "ended",
        });
      }
    },

    async mediaStatus(_workerUrl, sessionId) {
      if (!mediaCaps) throw new MeetingBridgeError("unsupported", "Fake worker does not support media v2.");
      const epoch = epochs.get(sessionId);
      if (!epoch) throw new MeetingBridgeError("not_found", "Session not found.");
      const activeScreenId = activeScreenBySession.get(sessionId) ?? null;
      const screenRec = activeScreenId
        ? screenShares.find((s) => s.sessionId === sessionId && s.shareId === activeScreenId)
        : null;
      const floor = participantFloorBySession.get(sessionId);
      return {
        epoch,
        capabilities: mediaCaps,
        micEnabled: Boolean(activeSpeechBySession.get(sessionId)),
        activeSpeechId: activeSpeechBySession.get(sessionId) ?? null,
        activeScreenId,
        speechQueuedMs: 0,
        screenFramesReceived: screenRec?.frames.length ?? 0,
        ...(floor
          ? {
              participantSpeaking: floor.speaking,
              lastParticipantSpeechMs: floor.silenceMs,
              activeSpeaker: floor.speaker,
            }
          : { participantSpeaking: false, lastParticipantSpeechMs: null, activeSpeaker: null }),
        lastSpeech: lastSpeechBySession.get(sessionId) ?? null,
      };
    },
  };

  const bridge: FakeMeetingBridge = {
    name: "fake-meeting-bridge",
    media,
    tunnels,
    started,
    ackedSeq,
    leaveCalls,
    cleanupCalls,
    speechTurns,
    screenShares,
    epochs,
    setBootId(next) {
      bootId = next;
    },
    setBusy(next) {
      forcedBusy = next;
    },
    setAccount(next) {
      account = next;
    },
    rotateEpoch(sessionId, epoch) {
      epochs.set(sessionId, epoch);
      activeSpeechBySession.set(sessionId, null);
      activeScreenBySession.set(sessionId, null);
    },
    setMediaCapabilities(caps) {
      mediaCaps = caps;
    },
    setParticipantSpeaking(sessionId, speaking, opts = {}) {
      participantFloorBySession.set(sessionId, {
        speaking,
        silenceMs: speaking ? 0 : (opts.silenceMs ?? 1500),
        speaker: opts.speaker ?? null,
      });
    },
    triggerBargeIn(sessionId) {
      const turnId = activeSpeechBySession.get(sessionId);
      const epoch = epochs.get(sessionId);
      if (!turnId || !epoch) return false;
      const rec = speechTurns.find((t) => t.sessionId === sessionId && t.turnId === turnId);
      if (rec) rec.stopped = true;
      activeSpeechBySession.set(sessionId, null);
      lastSpeechBySession.set(sessionId, { id: turnId, state: "cancelled", reason: "barge_in" });
      participantFloorBySession.set(sessionId, { speaking: true, silenceMs: 0, speaker: null });
      bridge.pushEvent(sessionId, {
        kind: "media_state",
        epoch,
        channel: "speech",
        id: turnId,
        state: "cancelled",
        reason: "barge_in",
        ...(rec?.text ? { text: rec.text } : {}),
      });
      return true;
    },
    pushEvent(sessionId, raw) {
      const list = eventsBySession.get(sessionId) ?? [];
      const seq = list.length + 1;
      const { audio, ...rest } = raw as Record<string, unknown> & { audio?: Uint8Array };
      const ev = { ...rest, seq, at: new Date().toISOString() } as MeetingFeedEvent;
      list.push(ev);
      eventsBySession.set(sessionId, list);
      if (ev.kind === "audio_ready" && audio) {
        audioByKey.set(`${sessionId}:${seq}`, { bytes: audio, contentType: ev.contentType || "audio/webm" });
      }
      if (ev.kind === "state_changed") states.set(sessionId, ev.state);
      if (ev.kind === "ended") {
        states.set(sessionId, "ended");
        if (activeSessionId === sessionId) activeSessionId = null;
      }
      if (ev.kind === "failed") {
        states.set(sessionId, "failed");
        if (activeSessionId === sessionId) activeSessionId = null;
      }
      return seq;
    },
    async health() {
      return [
        {
          workerId,
          workerUrl,
          protocolVersion: MEETING_PROTOCOL_VERSION,
          bootId,
          busy: forcedBusy || activeSessionId !== null,
          activeSessionId,
          platforms,
          account,
          ...(mediaCaps ? { media: mediaCaps } : {}),
        },
      ];
    },
    async startSession(tunnel, session) {
      if (forcedBusy || (activeSessionId !== null && activeSessionId !== session.sessionId)) {
        throw new MeetingBridgeError("busy", "Fake worker is busy.");
      }
      if (session.interactive && !mediaCaps) {
        throw new MeetingBridgeError("unsupported", "Fake worker does not support interactive media v2.");
      }
      tunnels.set(tunnel.sessionId, tunnel);
      started.set(session.sessionId, session);
      activeSessionId = session.sessionId;
      states.set(session.sessionId, "joining");
      if (!eventsBySession.has(session.sessionId)) eventsBySession.set(session.sessionId, []);
      const epoch = `epoch-${++epochSeq}`;
      epochs.set(session.sessionId, epoch);
      return {
        workerId,
        workerUrl,
        bootId,
        state: "joining",
        ...(mediaCaps ? { media: mediaCaps, epoch } : {}),
      };
    },
    async pullFeed(_workerUrl, sessionId, afterSeq) {
      const list = eventsBySession.get(sessionId);
      if (!list) throw new MeetingBridgeError("not_found", "Session not found.");
      return {
        bootId,
        state: states.get(sessionId) ?? "joining",
        events: list.filter((e) => e.seq > afterSeq),
      };
    },
    async fetchAudio(_workerUrl, sessionId, seq) {
      const chunk = audioByKey.get(`${sessionId}:${seq}`);
      if (!chunk) throw new MeetingBridgeError("not_found", `Audio ${seq} missing.`);
      return chunk;
    },
    async ack(_workerUrl, sessionId, seq) {
      ackedSeq.set(sessionId, Math.max(ackedSeq.get(sessionId) ?? 0, seq));
      for (const [k] of audioByKey) {
        const [sid, s] = k.split(":");
        if (sid === sessionId && Number(s) <= seq) audioByKey.delete(k);
      }
    },
    async leave(_workerUrl, sessionId) {
      leaveCalls.push(sessionId);
      if (states.has(sessionId) && !MEETING_TERMINAL_STATES.has(states.get(sessionId)!)) {
        bridge.pushEvent(sessionId, { kind: "ended", durationSeconds: 60 });
      }
    },
    async cleanup(_workerUrl, sessionId) {
      cleanupCalls.push(sessionId);
      tunnels.delete(sessionId);
      if (activeSessionId === sessionId) activeSessionId = null;
    },
  };
  return bridge;
}
