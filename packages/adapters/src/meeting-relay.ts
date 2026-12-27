import {
  MEETING_PROTOCOL_VERSION,
  type MeetingBridge,
  MeetingBridgeError,
  type MeetingFeedResponse,
  type MeetingMediaAuthHeaders,
  type MeetingMediaBridge,
  type MeetingMediaReceipt,
  type MeetingMediaStatus,
  type MeetingStartResult,
} from "./meeting";
import { type WalletRelayClient, WalletRelayError, type WalletRelayRequest } from "./wallet-relay";

/**
 * DougBot's own meeting bot for an installation (docs/adr/doug-0126-meeting-bot.md, addendum 2026-12-15, "DougBot's
 * bot for other servers", extended for V2 interactive media in docs/adr/doug-0238-meeting-live-assistant.md). Google
 * Meet turns down guests from a server, and desktop ("Run DougBot on this computer") or self-hosted servers without
 * their own Google bot account route Google Meet calls through dougbot.app over the wallet relay. Who transcribes and
 * generates voice/screens doesn't change: this server does, with its own engines or Doug Wallet.
 */

/** A session's `workerUrl` when DougBot's bot runs it: the scheme, then the workspace it runs for. */
const RELAY_SCHEME = "relay:";
export const isRelayedMeeting = (workerUrl: string | null | undefined) => Boolean(workerUrl?.startsWith(RELAY_SCHEME));

/** Waits between the tries of a piece of audio: the relay is across the internet, and a piece lost is words lost. */
const AUDIO_TRY_MS = [500, 2000];

const OFFERED_WAIT_MS = 4000;

/** Where a workspace's calls are read when DougBot's bot runs them. */
export const relayedMeetingAddress = (orgId: string) => `${RELAY_SCHEME}${orgId}`;

const mediaAuthHeaders = (opts: MeetingMediaAuthHeaders): Record<string, string> => ({
  "x-meeting-boot-id": opts.bootId,
  "x-meeting-epoch": opts.epoch,
});

export function withRelayedMeetings(
  own: MeetingBridge | null,
  client: Pick<WalletRelayClient, "request" | "services" | "available"> | null,
  options: { audioTryMs?: number[] } = {},
): MeetingBridge | null {
  if (!client) return own;
  const tries = options.audioTryMs ?? AUDIO_TRY_MS;

  async function servicesSnapshot() {
    // Never waits for a relay that is away: it is asked behind the scenes.
    if (!client!.available()) return null;
    // A screen waits on this: an answer that takes longer counts for the next time it is asked.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), OFFERED_WAIT_MS);
      timer.unref?.();
    });
    return Promise.race([client!.services().catch(() => null), timeout]).finally(() => clearTimeout(timer));
  }

  async function offered() {
    return (await servicesSnapshot())?.capabilities?.meetings === true;
  }

  async function offeredInteractive() {
    return (await servicesSnapshot())?.capabilities?.meetingsInteractive === true;
  }

  async function call(org: string, path: string, init: WalletRelayRequest = {}): Promise<Response> {
    let res: Response;
    try {
      // A call that is going on is asked for again at once after a blip, not a minute later.
      res = await client!.request(`meetings/sessions/${path}`, { ...init, org, evenIfAway: true });
    } catch (error) {
      if (error instanceof MeetingBridgeError) throw error;
      throw new MeetingBridgeError("unavailable", "DougBot's site didn't answer.");
    }
    if (res.ok) return res;
    const refused = await WalletRelayError.from(res);
    throw new MeetingBridgeError(
      refused.code === "meeting_not_found"
        ? "not_found"
        : refused.code === "meetings_busy" || refused.code === "meeting_media_busy"
          ? "busy"
          : refused.code === "meeting_media_stale"
            ? "stale"
            : refused.code === "meeting_media_oversized"
              ? "oversized"
              : refused.code === "meeting_media_backpressure"
                ? "backpressure"
                : refused.code === "meeting_media_unsupported" || refused.code === "meetings_interactive_unavailable"
                  ? "unsupported"
                  : res.status === 401 || res.status === 403
                    ? "auth"
                    : res.status === 404 || res.status >= 500
                      ? "unavailable"
                      : "failed",
      refused.message,
    );
  }
  const orgOf = (workerUrl: string) => workerUrl.slice(RELAY_SCHEME.length);
  const at = (sessionId: string, rest = "") => `${encodeURIComponent(sessionId)}${rest}`;
  const mine = () => {
    if (!own) throw new MeetingBridgeError("unavailable", "No meeting worker configured.");
    return own;
  };

  const ownMedia = (): MeetingMediaBridge => {
    if (!own?.media) {
      throw new MeetingBridgeError("unsupported", "This meeting worker does not support interactive voice/screen.");
    }
    return own.media;
  };

  const media: MeetingMediaBridge = {
    async startSpeech(workerUrl, sessionId, turnId, opts) {
      if (!isRelayedMeeting(workerUrl)) return ownMedia().startSpeech(workerUrl, sessionId, turnId, opts);
      const res = await call(orgOf(workerUrl), at(sessionId, "/speak/start"), {
        method: "POST",
        headers: mediaAuthHeaders(opts),
        body: JSON.stringify({
          turnId,
          ...(opts.sampleRate != null ? { sampleRate: opts.sampleRate } : {}),
          ...(opts.channels != null ? { channels: opts.channels } : {}),
          ...(opts.text != null ? { text: opts.text } : {}),
        }),
        timeoutMs: 15_000,
      });
      return (await res.json()) as MeetingMediaReceipt;
    },

    async pushSpeechPcm(workerUrl, sessionId, turnId, seq, pcm, opts) {
      if (!isRelayedMeeting(workerUrl)) return ownMedia().pushSpeechPcm(workerUrl, sessionId, turnId, seq, pcm, opts);
      const query = opts.final ? "?final=1" : "";
      const res = await call(
        orgOf(workerUrl),
        at(sessionId, `/speak/${encodeURIComponent(turnId)}/pcm/${seq}${query}`),
        {
          method: "POST",
          headers: mediaAuthHeaders(opts),
          body: pcm,
          contentType: "application/octet-stream",
          timeoutMs: 15_000,
        },
      );
      return (await res.json()) as MeetingMediaReceipt;
    },

    async stopSpeech(workerUrl, sessionId, turnId, opts) {
      if (!isRelayedMeeting(workerUrl)) return ownMedia().stopSpeech(workerUrl, sessionId, turnId, opts);
      await call(orgOf(workerUrl), at(sessionId, `/speak/${encodeURIComponent(turnId)}/stop`), {
        method: "POST",
        headers: mediaAuthHeaders(opts),
        timeoutMs: 10_000,
      });
    },

    async startScreen(workerUrl, sessionId, shareId, opts) {
      if (!isRelayedMeeting(workerUrl)) return ownMedia().startScreen(workerUrl, sessionId, shareId, opts);
      const res = await call(orgOf(workerUrl), at(sessionId, "/screen/start"), {
        method: "POST",
        headers: mediaAuthHeaders(opts),
        body: JSON.stringify({
          shareId,
          ...(opts.width != null ? { width: opts.width } : {}),
          ...(opts.height != null ? { height: opts.height } : {}),
          ...(opts.fps != null ? { fps: opts.fps } : {}),
          ...(opts.audio != null ? { audio: opts.audio } : {}),
          ...(opts.replace != null ? { replace: opts.replace } : {}),
          ...(opts.label != null ? { label: opts.label } : {}),
        }),
        timeoutMs: 25_000,
      });
      return (await res.json()) as MeetingMediaReceipt;
    },

    async pushScreenFrame(workerUrl, sessionId, shareId, seq, jpeg, opts) {
      if (!isRelayedMeeting(workerUrl))
        return ownMedia().pushScreenFrame(workerUrl, sessionId, shareId, seq, jpeg, opts);
      const query = opts.ptsMs != null ? `?ptsMs=${Math.max(0, Math.floor(opts.ptsMs))}` : "";
      const res = await call(
        orgOf(workerUrl),
        at(sessionId, `/screen/${encodeURIComponent(shareId)}/frame/${seq}${query}`),
        {
          method: "POST",
          headers: mediaAuthHeaders(opts),
          body: jpeg,
          contentType: "image/jpeg",
          timeoutMs: 15_000,
        },
      );
      return (await res.json()) as MeetingMediaReceipt;
    },

    async pushScreenPcm(workerUrl, sessionId, shareId, seq, pcm, opts) {
      if (!isRelayedMeeting(workerUrl)) return ownMedia().pushScreenPcm(workerUrl, sessionId, shareId, seq, pcm, opts);
      const query = opts.ptsMs != null ? `?ptsMs=${Math.max(0, Math.floor(opts.ptsMs))}` : "";
      const res = await call(
        orgOf(workerUrl),
        at(sessionId, `/screen/${encodeURIComponent(shareId)}/pcm/${seq}${query}`),
        {
          method: "POST",
          headers: mediaAuthHeaders(opts),
          body: pcm,
          contentType: "application/octet-stream",
          timeoutMs: 15_000,
        },
      );
      return (await res.json()) as MeetingMediaReceipt;
    },

    async stopScreen(workerUrl, sessionId, shareId, opts) {
      if (!isRelayedMeeting(workerUrl)) return ownMedia().stopScreen(workerUrl, sessionId, shareId, opts);
      await call(orgOf(workerUrl), at(sessionId, `/screen/${encodeURIComponent(shareId)}/stop`), {
        method: "POST",
        headers: mediaAuthHeaders(opts),
        timeoutMs: 10_000,
      });
    },

    async mediaStatus(workerUrl, sessionId) {
      if (!isRelayedMeeting(workerUrl)) return ownMedia().mediaStatus(workerUrl, sessionId);
      const res = await call(orgOf(workerUrl), at(sessionId, "/media"), { timeoutMs: 10_000 });
      return (await res.json()) as MeetingMediaStatus;
    },
  };

  return {
    name: own ? `${own.name}+relay` : "relay",
    relay: { alone: !own, offered, offeredInteractive },
    media,
    health: async () => (own ? await own.health() : []),

    async startSession(tunnel, session, route) {
      const wantsInteractive = Boolean(session.interactive);
      const canRelay =
        route?.relay === true &&
        session.platform === "google_meet" &&
        // A fixed IP is this workspace's own way out, kept from the start of the call to its end.
        tunnel.mode === "direct";
      // Probe own workers concurrently with relay capability check when both apply.
      const ownHealthPromise = canRelay && own ? own.health().catch(() => []) : null;
      const relayable = canRelay && (wantsInteractive ? await offeredInteractive() : await offered());
      if (!relayable) {
        if (!own) {
          throw new MeetingBridgeError(
            wantsInteractive ? "unsupported" : "unavailable",
            wantsInteractive
              ? "Interactive voice and screen sharing require a V2 meeting worker or DougBot's interactive relay."
              : "No meeting worker configured.",
          );
        }
        return own.startSession(tunnel, session, route);
      }

      const viaRelay = async (): Promise<MeetingStartResult> => {
        const res = await call(route.orgId, at(session.sessionId), {
          method: "PUT",
          body: JSON.stringify({
            meetingUrl: session.meetingUrl,
            sessionCode: session.sessionCode,
            lobbyTimeoutSec: session.lobbyTimeoutSec,
            maxDurationSec: session.maxDurationSec,
            emptyRoomTimeoutSec: session.emptyRoomTimeoutSec,
            useLogoCamera: session.useLogoCamera !== false,
            ...(wantsInteractive ? { interactive: true } : {}),
          }),
          timeoutMs: 45_000,
        }).catch((error) => {
          // No answer may be a bot already on its way: it is called back, or two would knock.
          if (error instanceof MeetingBridgeError && error.code === "unavailable")
            void call(route.orgId, at(session.sessionId), { method: "DELETE", timeoutMs: 15_000 }).catch(() => {});
          throw error;
        });
        const body = (await res.json()) as Pick<MeetingStartResult, "bootId" | "state" | "media" | "epoch">;
        return {
          // One per call: an installation's workspaces may each have one going, and a worker holds one at a time.
          workerId: `dougbot.app/${session.sessionId}`,
          workerUrl: relayedMeetingAddress(route.orgId),
          bootId: body.bootId,
          state: body.state,
          ...(body.media ? { media: body.media } : {}),
          ...(body.epoch ? { epoch: body.epoch } : {}),
        };
      };

      // This server's own bot first when it has an account of its own (and V2 media when interactive); else DougBot's,
      // and this one's guest only when DougBot's can't go: a guest is mostly turned down on Google Meet.
      const ownAccount = ownHealthPromise
        ? (await ownHealthPromise).some(
            (w) =>
              w.account &&
              !w.busy &&
              w.protocolVersion === MEETING_PROTOCOL_VERSION &&
              (!wantsInteractive || Boolean(w.media?.microphone && w.media?.screen)),
          )
        : false;
      const ways = ownAccount
        ? [() => mine().startSession(tunnel, session, route), viaRelay]
        : own
          ? [viaRelay, () => mine().startSession(tunnel, session, route)]
          : [viaRelay];
      let first: unknown;
      for (const way of ways) {
        try {
          return await way();
        } catch (error) {
          first ??= error;
        }
      }
      throw first;
    },

    async pullFeed(workerUrl, sessionId, afterSeq, waitSec = 20) {
      if (!isRelayedMeeting(workerUrl)) return mine().pullFeed(workerUrl, sessionId, afterSeq, waitSec);
      const res = await call(orgOf(workerUrl), at(sessionId, `/feed?after=${afterSeq}&wait=${waitSec}`), {
        timeoutMs: (waitSec + 15) * 1000,
      });
      return (await res.json()) as MeetingFeedResponse;
    },

    async fetchAudio(workerUrl, sessionId, seq) {
      if (!isRelayedMeeting(workerUrl)) return mine().fetchAudio(workerUrl, sessionId, seq);
      for (let i = 0; ; i++) {
        try {
          const res = await call(orgOf(workerUrl), at(sessionId, `/audio/${seq}`), { timeoutMs: 30_000 });
          return {
            bytes: new Uint8Array(await res.arrayBuffer()),
            contentType: res.headers.get("content-type") || "audio/webm",
          };
        } catch (error) {
          const gone = error instanceof MeetingBridgeError && error.code === "not_found";
          if (gone || i >= tries.length) throw error;
          await new Promise((done) => setTimeout(done, tries[i]));
        }
      }
    },

    async ack(workerUrl, sessionId, seq) {
      if (!isRelayedMeeting(workerUrl)) return mine().ack(workerUrl, sessionId, seq);
      await call(orgOf(workerUrl), at(sessionId, "/ack"), {
        method: "POST",
        body: JSON.stringify({ seq }),
        timeoutMs: 15_000,
      });
    },

    async leave(workerUrl, sessionId) {
      if (!isRelayedMeeting(workerUrl)) return mine().leave(workerUrl, sessionId);
      await call(orgOf(workerUrl), at(sessionId, "/leave"), { method: "POST", timeoutMs: 15_000 });
    },

    async cleanup(workerUrl, sessionId) {
      if (!isRelayedMeeting(workerUrl)) return mine().cleanup(workerUrl, sessionId);
      await call(orgOf(workerUrl), at(sessionId), { method: "DELETE", timeoutMs: 15_000 }).catch(() => {});
    },
  };
}
