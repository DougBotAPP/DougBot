import {
  MEETING_PROTOCOL_VERSION,
  type MeetingBridge,
  MeetingBridgeError,
  type MeetingFeedResponse,
  type MeetingMediaBridge,
  type MeetingStartResult,
} from "./meeting";
import { type WalletRelayClient, WalletRelayError, type WalletRelayRequest } from "./wallet-relay";

/**
 * DougBot's own meeting bot for an installation (docs/adr/doug-0126-meeting-bot.md, addendum 2026-12-15, "DougBot's
 * bot for other servers"). Google Meet turns down guests from a server, and a self-hosted one rarely has a Google
 * account for its bot: such a call is asked of dougbot.app, whose bot has one, over the relay that carries the wallet.
 * The bot there joins, and this server pulls its feed and its audio exactly as it does from its own worker. Who
 * transcribes doesn't change: this server does, with its own engines.
 */

/** A session's `workerUrl` when DougBot's bot runs it: the scheme, then the workspace it runs for. */
const RELAY_SCHEME = "relay:";
export const isRelayedMeeting = (workerUrl: string | null | undefined) => Boolean(workerUrl?.startsWith(RELAY_SCHEME));

/** Waits between the tries of a piece of audio: the relay is across the internet, and a piece lost is words lost. */
const AUDIO_TRY_MS = [500, 2000];

const OFFERED_WAIT_MS = 4000;

/** Where a workspace's calls are read when DougBot's bot runs them. */
export const relayedMeetingAddress = (orgId: string) => `${RELAY_SCHEME}${orgId}`;

export function withRelayedMeetings(
  own: MeetingBridge | null,
  client: Pick<WalletRelayClient, "request" | "services" | "available"> | null,
  options: { audioTryMs?: number[] } = {},
): MeetingBridge | null {
  if (!client) return own;
  const tries = options.audioTryMs ?? AUDIO_TRY_MS;

  async function offered() {
    // Never waits for a relay that is away: it is asked behind the scenes.
    if (!client!.available()) return false;
    // A screen waits on this: an answer that takes longer counts for the next time it is asked.
    const services = await Promise.race([
      client!.services().catch(() => null),
      new Promise<null>((done) => setTimeout(() => done(null), OFFERED_WAIT_MS)),
    ]);
    return services?.capabilities?.meetings === true;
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
        : refused.code === "meetings_busy"
          ? "busy"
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

  const ownMedia = (workerUrl: string): MeetingMediaBridge => {
    if (isRelayedMeeting(workerUrl) || !own?.media) {
      throw new MeetingBridgeError(
        "unsupported",
        "Interactive voice and screen sharing require an installation-owned meeting worker (not DougBot's shared relay).",
      );
    }
    return own.media;
  };

  return {
    name: own ? `${own.name}+relay` : "relay",
    relay: { alone: !own, offered },
    ...(own?.media
      ? {
          media: {
            startSpeech: (w, s, t, o) => ownMedia(w).startSpeech(w, s, t, o),
            pushSpeechPcm: (w, s, t, seq, pcm, o) => ownMedia(w).pushSpeechPcm(w, s, t, seq, pcm, o),
            stopSpeech: (w, s, t, o) => ownMedia(w).stopSpeech(w, s, t, o),
            startScreen: (w, s, sh, o) => ownMedia(w).startScreen(w, s, sh, o),
            pushScreenFrame: (w, s, sh, seq, j, o) => ownMedia(w).pushScreenFrame(w, s, sh, seq, j, o),
            pushScreenPcm: (w, s, sh, seq, p, o) => ownMedia(w).pushScreenPcm(w, s, sh, seq, p, o),
            stopScreen: (w, s, sh, o) => ownMedia(w).stopScreen(w, s, sh, o),
            mediaStatus: (w, s) => ownMedia(w).mediaStatus(w, s),
          },
        }
      : {}),
    health: async () => (own ? await own.health() : []),

    async startSession(tunnel, session, route) {
      // Interactive voice/screen sharing runs strictly on installation-owned workers; DougBot's shared relay stays listen-only.
      if (session.interactive) {
        if (!own) {
          throw new MeetingBridgeError(
            "unsupported",
            "Interactive voice and screen sharing require a self-hosted meeting worker.",
          );
        }
        return own.startSession(tunnel, session, route);
      }
      const relayable =
        route?.relay === true &&
        session.platform === "google_meet" &&
        // A fixed IP is this workspace's own way out, kept from the start of the call to its end.
        tunnel.mode === "direct" &&
        (await offered());
      if (!relayable) return mine().startSession(tunnel, session, route);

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
          }),
          timeoutMs: 45_000,
        }).catch((error) => {
          // No answer may be a bot already on its way: it is called back, or two would knock.
          if (error instanceof MeetingBridgeError && error.code === "unavailable")
            void call(route.orgId, at(session.sessionId), { method: "DELETE", timeoutMs: 15_000 }).catch(() => {});
          throw error;
        });
        const body = (await res.json()) as Pick<MeetingStartResult, "bootId" | "state">;
        return {
          // One per call: an installation's workspaces may each have one going, and a worker holds one at a time.
          workerId: `dougbot.app/${session.sessionId}`,
          workerUrl: relayedMeetingAddress(route.orgId),
          bootId: body.bootId,
          state: body.state,
        };
      };

      // This server's own bot first when it has an account of its own; else DougBot's, and this one's guest only when
      // DougBot's can't go: a guest is mostly turned down, and each knock makes the next call's harder.
      const ownAccount = own
        ? (await own.health().catch(() => [])).some(
            (w) => w.account && !w.busy && w.protocolVersion === MEETING_PROTOCOL_VERSION,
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
