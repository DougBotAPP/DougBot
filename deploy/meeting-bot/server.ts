import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MeetingStartRequest } from "../../packages/adapters/src/meeting";
import { ACCOUNT_FILE, holdsSignIn } from "./account";
import { ensurePulseNullSink, SpeakerAudioCapturer } from "./audio";
import { ensureDougBotLogoY4m, ensureSilentWav } from "./avatar";
import { BufferBudget, SessionBuffer } from "./buffer";
import { type BrowserHandle, launchMeetingBrowser } from "./chrome";
import { googleMeetDriver } from "./drivers/google-meet";
import { microsoftTeamsDriver } from "./drivers/microsoft-teams";
import type { DriverFailureDetail, MeetingPlatformDriver } from "./drivers/types";
import {
  CHAT_LOST_TIMEOUT_MS,
  nextLateJoinRepostAt,
  ParticipantTracker,
  permitsOutput,
  UNREADABLE_LIST_REPOST_MS,
} from "./gate";
import { MEDIA, MediaController, mediaError } from "./media";
import { ACTIVE_POLL_MS, IDLE_POLL_MS, MEDIA_ACTIVE_HOLD_MS, meetingPollIntervalMs } from "./poll";

export { ACTIVE_POLL_MS, IDLE_POLL_MS, MEDIA_ACTIVE_HOLD_MS, meetingPollIntervalMs };

/**
 * Single-session meeting-bot worker (docs/adr/doug-0126-meeting-bot.md).
 * Runs inside an isolated `internal: true` network (`meeting-media`) with zero API keys.
 * Listens on `:8092` exclusively for `meeting-egress` control forwarding.
 */

const PROTOCOL_VERSION = 1;
const WORKER_ID = process.env.MEETING_WORKER_ID || `meeting-bot-${randomUUID().slice(0, 8)}`;
const BOOT_ID = randomUUID();
const PROXY_URL = process.env.MEETING_EGRESS_PROXY_URL || "http://meeting-egress:8091";
const SERVER_ABSENT_LEAVE_MS = 10 * 60_000;
/** How long the call's screen may be missing or unreadable before the bot takes the call for over. */
const CALL_GONE_MS = Number(process.env.MEETING_CALL_GONE_MS || 5000);
const PAGE_LOST_MS = Number(process.env.MEETING_PAGE_LOST_MS || 30_000);
const MEMORY_RELOAD_MB = Number(process.env.MEETING_MEMORY_RELOAD_MB || 1700);
const LOGO_Y4M_PATH = process.env.MEETING_LOGO_Y4M || join("/tmp", "dougbot-notes-logo.y4m");

const DRIVERS: Record<string, MeetingPlatformDriver> = {
  google_meet: googleMeetDriver,
  microsoft_teams: microsoftTeamsDriver,
};

/** How long a call turned down by Meet itself, as a guest, says the next will be too: each knock more makes it longer. */
const GUEST_REFUSED_MS = 60 * 60_000;
let guestRefusedAtMs = Number.NEGATIVE_INFINITY;

/** Only supplied by the offline Chrome fixture. Never populated from the network. */
interface WorkerFixture {
  driver: MeetingPlatformDriver;
  launch: typeof launchMeetingBrowser;
  onCapturer?: (capturer: SpeakerAudioCapturer) => void;
}
const budget = new BufferBudget();
interface ActiveRun {
  epoch: string;
  interactive: boolean;
  media?: MediaController;
  cleanup?: boolean;
  sessionId: string;
  state: string;
  buffer: SessionBuffer;
  cancelled: boolean;
  lastPullMs: number;
  browser: BrowserHandle | null;
  capturer: SpeakerAudioCapturer | null;
  startedAtMs: number;
  lastMediaActivityMs: number;
  wakeLoop?: () => void;
}

let active: ActiveRun | null = null;
const finishedBuffers = new Map<string, { state: string; buffer: SessionBuffer; finishedAtMs: number }>();

function pruneFinished() {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [id, item] of finishedBuffers) {
    if (item.finishedAtMs < cutoff) {
      item.buffer.clear();
      finishedBuffers.delete(id);
    }
  }
}

/** What the bot did, for whoever runs the server: states, reasons and times, never a name, a link or a word said. */
function logStep(run: ActiveRun, step: string, detail: Record<string, string | number | boolean | undefined> = {}) {
  const seconds = Math.round((Date.now() - run.startedAtMs) / 1000);
  console.log(JSON.stringify({ at: new Date().toISOString(), session: run.sessionId, seconds, step, ...detail }));
}

async function runSession(run: ActiveRun, req: MeetingStartRequest, fixture?: WorkerFixture) {
  const driver = fixture?.driver ?? DRIVERS[req.platform];
  if (!driver) {
    run.state = "failed";
    run.buffer.push({ kind: "failed", reason: "platform_changed", durationSeconds: 0 });
    return;
  }
  const fail = (reason: string, durationSeconds: number, detail?: DriverFailureDetail) => {
    run.state = "failed";
    run.buffer.push({ kind: "failed", reason, durationSeconds });
    logStep(run, "failed", { reason, durationSeconds, ...detail });
  };

  const over = (durationSeconds: number) => {
    run.state = "ended";
    run.buffer.push({ kind: "ended", durationSeconds });
    logStep(run, "ended", { durationSeconds });
  };

  try {
    const sinkMonitor = fixture ? "fixture" : await ensurePulseNullSink("dougbot_meeting");
    // Checked before anyone is asked to let it in: a bot that hears nothing has no business in the room.
    if (!sinkMonitor) {
      fail("media_unreachable", 0);
      return;
    }
    const logoPath = req.useLogoCamera !== false ? await ensureDougBotLogoY4m(LOGO_Y4M_PATH).catch(() => null) : null;
    const pickDisplay = () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const candidate = 120 + Math.floor(Math.random() * 780);
        if (!existsSync(`/tmp/.X${candidate}-lock`) && !existsSync(`/tmp/.X11-unix/X${candidate}`)) return candidate;
      }
      return 900 + Math.floor(Math.random() * 90);
    };
    const displayNum = pickDisplay();
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const debugPort = probe.port ?? 19200 + Math.floor(Math.random() * 5000);
    probe.stop(true);

    const setState = (state: string, reason?: string) => {
      // A knock tried again is still the same "joining": the card has nothing new to say.
      if (run.state === state && !reason && run.buffer.lastSeq > 0) return;
      run.state = state;
      run.buffer.push({ kind: "state_changed", state, ...(reason ? { reason } : {}) });
      logStep(run, state, { reason });
    };

    run.browser = await (fixture?.launch ?? launchMeetingBrowser)({
      proxyUrl: PROXY_URL,
      proxyUser: req.proxyUser,
      proxyPass: req.proxyPass,
      displayNum,
      debugPort,
      pulseSink: "dougbot_meeting",
      logoY4mPath: logoPath,
      interactive: !!req.interactive,
      silenceWavPath: ensureSilentWav(join(dirname(LOGO_Y4M_PATH), "silence.wav")),
      accountFile: req.platform === "google_meet" ? ACCOUNT_FILE : undefined,
    });

    const browser = run.browser;
    const leave = async () => {
      await run.media?.shutdown();
      await driver.leaveCall(browser);
    };
    if (run.cancelled) {
      over(0);
      return;
    }
    const meetGuest = req.platform === "google_meet" && !browser.signedIn;
    logStep(run, "browser", { account: Boolean(browser.signedIn) });
    const serverGone = () => Date.now() - run.lastPullMs > SERVER_ABSENT_LEAVE_MS;
    const joinInput = {
      meetingUrl: req.meetingUrl,
      displayName: req.displayName,
      transparencyNotice: req.transparencyNotice,
      sessionCode: req.sessionCode,
      lobbyTimeoutSec: req.lobbyTimeoutSec,
      useLogoCamera: Boolean(logoPath),
      knockOnce: meetGuest && Date.now() - guestRefusedAtMs < GUEST_REFUSED_MS,
    };
    const joined = await driver.joinAndWaitLobby(
      browser,
      joinInput,
      (s) => setState(s),
      () => run.cancelled || serverGone(),
    );

    if (meetGuest && joined.ok) guestRefusedAtMs = Number.NEGATIVE_INFINITY;
    if (meetGuest && !joined.ok && joined.reason === "bot_blocked") guestRefusedAtMs = Date.now();
    if (!joined.ok) {
      // Told to leave while it waited: nobody turned it down.
      await leave();
      if (run.cancelled) over(0);
      else fail(serverGone() ? "bridge_lost" : joined.reason, 0, serverGone() ? undefined : joined.detail);
      return;
    }

    const joinedAtMs = Date.now();
    const hardDeadlineMs = joinedAtMs + req.maxDurationSec * 1000;
    const seconds = () => Math.round((Date.now() - joinedAtMs) / 1000);
    const shouldAbortAdmission = () => run.cancelled || serverGone() || Date.now() >= hardDeadlineMs;
    const confirmPostNoticeGate = async (): Promise<"ok" | "cancelled" | "failed"> => {
      if (run.cancelled) return "cancelled";
      if (serverGone()) {
        await leave();
        fail("bridge_lost", seconds());
        return "failed";
      }
      if (Date.now() >= hardDeadlineMs) {
        await leave();
        fail("limit", seconds());
        return "failed";
      }
      const confirmed = await driver.observeRoom(browser, req.sessionCode, joinedAtMs).catch(() => null);
      if (run.cancelled) return "cancelled";
      if (confirmed?.chat.stopRequested) {
        run.buffer.push({ kind: "stop_requested" });
        run.cancelled = true;
        return "cancelled";
      }
      if (!permitsOutput(confirmed)) {
        await leave();
        fail("chat_lost", seconds());
        return "failed";
      }
      return "ok";
    };
    const tracker = new ParticipantTracker();
    // Who is here before the notice reads it; whoever comes after it gets one of their own.
    const first = await driver.observeRoom(browser, req.sessionCode, joinedAtMs).catch(() => null);
    if (first) tracker.seed(first.participants, first.totalCount);
    // Transparency Gate (fail-closed): audio capture process does NOT exist before confirmation!
    const gate = await driver.postAndConfirmNotice(browser, req.transparencyNotice, req.sessionCode);
    if (!gate.ok) {
      await leave();
      fail(gate.reason, 0);
      return;
    }

    // Told to leave while it said who it was: it goes without having listened.
    const postGate = req.interactive ? await confirmPostNoticeGate() : run.cancelled ? "cancelled" : "ok";
    if (postGate === "failed") return;
    if (postGate === "cancelled" || run.cancelled) {
      await leave();
      over(0);
      return;
    }

    let lastNoticeMs = Date.now();
    run.buffer.push({ kind: "transparency_posted", code: req.sessionCode });
    if (req.interactive) {
      run.media = new MediaController(BOOT_ID, run.epoch, req.interactive, driver, run.buffer, browser, (speaking) => {
        run.capturer?.setAssistantSpeaking(speaking);
      });
      await run.media.enable();
      if (run.cancelled) {
        await leave();
        over(0);
        return;
      }
    }
    setState("live");
    // Only now, with the notice in the chat, does anything listen.
    run.capturer = new SpeakerAudioCapturer(
      sinkMonitor,
      {
        onChunk: (chunk) => {
          run.buffer.push(
            {
              kind: "audio_ready",
              startMs: chunk.startMs,
              endMs: chunk.endMs,
              durationMs: chunk.durationMs,
              contentType: chunk.contentType,
              speakers: chunk.speakers,
              confidence: chunk.confidence,
            },
            { bytes: chunk.bytes, contentType: chunk.contentType },
          );
        },
        onDriftGap: (startMs, endMs) => {
          run.buffer.push({ kind: "gap_marked", reason: "clock_drift", startMs, endMs });
        },
        onParticipantSpeech: (speaking, speaker) => {
          if (speaking) {
            run.lastMediaActivityMs = Date.now();
            run.wakeLoop?.();
          }
          run.media?.setParticipantActivity(speaking, speaker || undefined);
        },
        onBargeIn: (speaker) => {
          if (run.media?.speaking) {
            logStep(run, "barge_in", { hasSpeaker: Boolean(speaker) });
            void run.media.bargeIn().catch(() => {});
          }
        },
      },
      { interactive: !!req.interactive },
    );
    if (!fixture) run.capturer.start();
    else fixture.onCapturer?.(run.capturer);

    if (first?.participants) {
      run.buffer.push({
        kind: "participants_changed",
        participants: first.participants,
        totalCount: first.totalCount,
      });
    }
    let goneSinceMs: number | null = null;
    let lostSinceMs: number | null = null;
    let pendingLateJoinAtMs: number | null = null;
    let chatLostSinceMs: number | null = null;
    let aloneSinceMs: number | null = null;
    let reloadedOnce = false;
    let nextMemoryCheck = 0;
    type Notice = Awaited<ReturnType<MeetingPlatformDriver["postAndConfirmNotice"]>>;
    type PendingNotice = { trigger: "late_join" | "periodic_fallback"; result?: Notice };
    let pendingNotice: PendingNotice | undefined;
    let pausedSinceMs: number | null = null;
    let idlePolls = 0;

    const sleepPoll = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          run.wakeLoop = undefined;
          resolve();
        }, ms);
        run.wakeLoop = () => {
          clearTimeout(timer);
          run.wakeLoop = undefined;
          resolve();
        };
      });

    while (!run.cancelled) {
      const now = Date.now();
      if (now >= hardDeadlineMs) {
        await leave();
        fail("limit", seconds());
        return;
      }
      if (serverGone()) {
        await leave();
        fail("bridge_lost", seconds());
        return;
      }

      // One reading is not the truth: a page busy or redrawing itself must not end a meeting people are in.
      let observeErr: string | undefined;
      const snap = await driver.observeRoom(browser, req.sessionCode, joinedAtMs).catch((err) => {
        observeErr = err instanceof Error ? err.name : "Error";
        return null;
      });
      if (run.cancelled) break;
      if (!permitsOutput(snap)) {
        if (snap?.inCall) run.capturer?.setPaused(true);
        await run.media?.shutdown();
      }
      if (!snap) {
        // What was heard while the chat was in sight is kept; nothing more is, until it is in sight again.
        if (lostSinceMs === null) await run.capturer?.flushChunk().catch(() => {});
        lostSinceMs ??= now;
        run.capturer?.setPaused(true);
        if (now - lostSinceMs >= PAGE_LOST_MS) {
          fail("platform_changed", seconds(), { stage: "observe_room", screen: observeErr ?? "eval_failed" });
          return;
        }
        await Bun.sleep(1000);
        continue;
      }
      if (!snap.inCall) {
        // Not paused: outside the call there is nothing to hear, and its last words are still in the recorder's hands.
        goneSinceMs ??= now;
        if (now - goneSinceMs >= CALL_GONE_MS) {
          logStep(run, "call_over");
          break;
        }
        await Bun.sleep(500);
        continue;
      }
      if (lostSinceMs !== null || goneSinceMs !== null) {
        lostSinceMs = null;
        goneSinceMs = null;
        if (run.state === "live") run.capturer?.setPaused(false);
      }

      if (snap.chat.stopRequested) {
        run.buffer.push({ kind: "stop_requested" });
        run.capturer?.setPaused(true);
        await leave();
        break;
      }

      // Continuous chat readability gate: 30 s unreadable -> fail closed and leave
      if (!snap.chat.chatReadable) {
        if (chatLostSinceMs === null) chatLostSinceMs = now;
        run.capturer?.setPaused(true);
        if (run.state !== "paused") setState("paused", "chat_lost");
        if (now - chatLostSinceMs >= CHAT_LOST_TIMEOUT_MS) {
          await leave();
          fail("chat_lost", seconds());
          return;
        }
      } else {
        chatLostSinceMs = null;
        if (run.state === "paused" && pausedSinceMs === null) {
          if (run.media && !run.media.open) await run.media.enable();
          run.capturer?.setPaused(false);
          setState("live");
        }
      }

      if (run.media && !run.media.open && run.state === "live" && permitsOutput(snap)) {
        try {
          // Recover from transient observeRoom/inCall/observeMedia blips on the same document (a new epoch is active);
          // only a genuinely replaced document throws "Meeting document changed" and fails closed.
          await run.media.enable();
        } catch (err) {
          if (err instanceof Error && err.message === "Meeting document changed") {
            await leave();
            fail("platform_changed", seconds());
            return;
          }
        }
      }

      if (snap.activeSpeaker) {
        run.capturer?.observeSpeaker(snap.activeSpeaker);
        run.media?.setParticipantActivity(run.capturer?.getSpeechActivity().speaking ?? false, snap.activeSpeaker);
      }

      // Track participants + late-joiner single window (`max(arrival + 10 s, lastNotice + 60 s)`)
      if (snap.participants) {
        if (tracker.observe(snap.participants, snap.totalCount)) {
          run.buffer.push({
            kind: "participants_changed",
            participants: snap.participants,
            totalCount: snap.totalCount,
          });
          if (pendingLateJoinAtMs === null) pendingLateJoinAtMs = now;
        }
      }

      const needsLateRepost =
        pendingLateJoinAtMs !== null && now >= nextLateJoinRepostAt(pendingLateJoinAtMs, lastNoticeMs);
      const needsFallbackRepost = snap.participants === null && now - lastNoticeMs >= UNREADABLE_LIST_REPOST_MS;

      // A slow notice echo must not block removal, chat or stop checks.
      if (!pendingNotice && snap.chat.chatReadable && (needsLateRepost || needsFallbackRepost)) {
        const notice: PendingNotice = { trigger: needsLateRepost ? "late_join" : "periodic_fallback" };
        pendingNotice = notice;
        void driver
          .postAndConfirmNotice(browser, req.transparencyNotice, req.sessionCode, {
            keepMicOpen: run.media?.speaking,
          })
          .then(
            (result) => {
              notice.result = result;
            },
            () => {
              notice.result = { ok: false, reason: "notice_unconfirmed" };
            },
          );
      }
      if (pendingNotice?.result) {
        const { result: repost, trigger } = pendingNotice;
        pendingNotice = undefined;
        if (repost.ok && snap.chat.chatReadable) {
          if (run.media && !run.media.open) await run.media.enable();
          lastNoticeMs = Date.now();
          pendingLateJoinAtMs = null;
          pausedSinceMs = null;
          run.capturer?.setPaused(false);
          if (run.state === "paused") setState("live");
          run.buffer.push({
            kind: "transparency_reposted",
            code: req.sessionCode,
            trigger,
          });
        } else if (!repost.ok) {
          await run.media?.shutdown();
          run.capturer?.setPaused(true);
          if (pausedSinceMs === null) pausedSinceMs = now;
          if (run.state !== "paused") setState("paused", repost.reason);
          if (now - pausedSinceMs >= 120_000) {
            await leave();
            fail(repost.reason, seconds());
            return;
          }
        }
      }

      // Empty room auto-leave (<= 1 participant means only the bot remains)
      if (snap.totalCount > 0 && snap.totalCount <= 1) {
        if (aloneSinceMs === null) aloneSinceMs = now;
        if (now - aloneSinceMs >= req.emptyRoomTimeoutSec * 1000) {
          await leave();
          break;
        }
      } else {
        aloneSinceMs = null;
      }

      // Memory watchdog: reload tab once if PSS crosses threshold
      const checkMemory = !reloadedOnce && !pendingNotice && now >= nextMemoryCheck;
      if (checkMemory) nextMemoryCheck = now + 1000;
      const pss = checkMemory ? await browser.pssMb() : 0;
      if (checkMemory && pss >= MEMORY_RELOAD_MB && !run.cancelled) {
        reloadedOnce = true;
        const reloadStart = now - joinedAtMs;
        run.capturer?.setPaused(true);
        logStep(run, "tab_reload", { pss: Math.round(pss) });
        // A fresh page is outside the call: the bot goes in and says who it is all over again.
        await leave();
        const back = await driver.joinAndWaitLobby(browser, joinInput, () => {}, shouldAbortAdmission);
        if (run.cancelled) break;
        if (serverGone()) {
          await leave();
          fail("bridge_lost", seconds());
          return;
        }
        if (Date.now() >= hardDeadlineMs) {
          await leave();
          fail("limit", seconds());
          return;
        }
        const regate = back.ok
          ? await driver.postAndConfirmNotice(browser, req.transparencyNotice, req.sessionCode)
          : back;
        if (!regate.ok) {
          await leave();
          fail(regate.reason, seconds());
          return;
        }
        const postRegate = await confirmPostNoticeGate();
        if (postRegate === "failed") return;
        if (postRegate === "cancelled" || run.cancelled) break;
        if (run.media) await run.media.enable(true);
        lastNoticeMs = Date.now();
        run.buffer.push({
          kind: "gap_marked",
          reason: "tab_reloaded",
          startMs: reloadStart,
          endMs: Date.now() - joinedAtMs,
        });
        run.capturer?.setPaused(false);
      }

      const mediaActive = Boolean(
        run.media &&
          (run.media.speaking ||
            !run.media.open ||
            run.capturer?.getSpeechActivity().speaking ||
            pendingNotice !== undefined ||
            chatLostSinceMs !== null ||
            Date.now() - run.lastMediaActivityMs < MEDIA_ACTIVE_HOLD_MS),
      );
      if (mediaActive) idlePolls = 0;
      else idlePolls++;
      await sleepPoll(meetingPollIntervalMs({ hasMedia: Boolean(run.media), mediaActive, idlePolls }));
    }

    await run.media?.shutdown();
    await run.capturer?.stop();
    await leave();
    over(seconds());
  } catch (error) {
    await run.media?.shutdown();
    // The message only: a page's own error can carry its address.
    logStep(run, "error", {
      error: String(error)
        .replace(/https?:\/\/\S+/g, "[link]")
        .slice(0, 200),
    });
    fail("network", Math.round((Date.now() - run.startedAtMs) / 1000));
  } finally {
    await run.media?.shutdown();
    await run.capturer?.stop().catch(() => {});
    await run.browser?.close().catch(() => {});
    run.capturer = null;
    run.browser = null;
    if (active === run) {
      if (run.cleanup) run.buffer.clear();
      else finishedBuffers.set(run.sessionId, { state: run.state, buffer: run.buffer, finishedAtMs: Date.now() });
      active = null;
    }
    pruneFinished();
  }
}

let reservation: string | null = null;
function startResult(run: ActiveRun) {
  return { workerId: WORKER_ID, bootId: BOOT_ID, state: run.state, media: MEDIA, epoch: run.media?.epoch ?? run.epoch };
}
export function startMeetingBotServer(port = Number(process.env.PORT || 8092), fixture?: WorkerFixture) {
  return Bun.serve({
    hostname: process.env.HOST || "0.0.0.0",
    port,
    // Past the longest feed wait (25 s): Bun's own 10 s cuts a pull of a quiet call, which reads as a bot gone.
    idleTimeout: 60,
    maxRequestBodySize: 256 * 1024,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/health") {
        return Response.json({
          protocolVersion: PROTOCOL_VERSION,
          workerId: WORKER_ID,
          bootId: BOOT_ID,
          media: MEDIA,
          busy: active !== null || reservation !== null,
          activeSessionId: active?.sessionId ?? reservation,
          platforms: ["google_meet", "microsoft_teams"],
          // Whether Meet will see an account or a guest: what decides who answers for a call (the server's own bot or
          // DougBot's), and what tells an operator that the sign-in is over.
          account: holdsSignIn(ACCOUNT_FILE),
        });
      }

      const mediaPath = /^\/v2\/sessions\/([\w-]{1,128})\/(.+)$/.exec(url.pathname);
      if (mediaPath) {
        if (
          active?.interactive &&
          active.sessionId === mediaPath[1] &&
          !active.cancelled &&
          !active.media &&
          req.method === "GET" &&
          mediaPath[2] === "media"
        ) {
          return Response.json({
            epoch: active.epoch,
            capabilities: MEDIA,
            micEnabled: false,
            activeSpeechId: null,
            activeScreenId: null,
            speechQueuedMs: 0,
            screenFramesReceived: 0,
          });
        }
        if (
          !active?.media ||
          active.cancelled ||
          active.sessionId !== mediaPath[1] ||
          (req.method !== "GET" && active.state !== "live")
        )
          return mediaError(409);
        if (req.method !== "GET") {
          active.lastMediaActivityMs = Date.now();
          active.wakeLoop?.();
        }
        return active.media.handle(req, url, mediaPath[2]!);
      }
      const sessionMatch = /^\/v1\/sessions\/([\w-]{1,128})(?:\/(feed|ack|leave)|\/audio\/(\d+))?$/.exec(url.pathname);
      if (!sessionMatch?.[1]) return Response.json({ error: "not_found" }, { status: 404 });
      const sessionId = sessionMatch[1];
      const action = sessionMatch[2];
      const audioSeq = sessionMatch[3] ? Number(sessionMatch[3]) : null;

      if (!action && audioSeq === null && req.method === "PUT") {
        if (reservation || (active && active.sessionId !== sessionId)) {
          return Response.json({ error: "busy", activeSessionId: active?.sessionId ?? reservation }, { status: 409 });
        }
        if (active && active.sessionId === sessionId) {
          return Response.json(startResult(active));
        }
        reservation = sessionId;
        let body: MeetingStartRequest;
        try {
          body = (await req.json()) as MeetingStartRequest;
          if (
            !body ||
            !Object.hasOwn(DRIVERS, body.platform) ||
            typeof body.meetingUrl !== "string" ||
            (body.interactive !== undefined &&
              (body.interactive?.version !== 2 ||
                ![body.interactive.microphone, body.interactive.screen, body.interactive.screenAudio].every(
                  (v) => typeof v === "boolean",
                )))
          )
            return mediaError(400);
        } catch {
          return mediaError(400);
        } finally {
          reservation = null;
        }
        finishedBuffers.get(sessionId)?.buffer.clear();
        finishedBuffers.delete(sessionId);
        const run: ActiveRun = {
          sessionId,
          state: "joining",
          buffer: new SessionBuffer(undefined, budget),
          epoch: crypto.randomUUID(),
          interactive: !!body.interactive,
          cancelled: false,
          lastPullMs: Date.now(),
          browser: null,
          capturer: null,
          startedAtMs: Date.now(),
          lastMediaActivityMs: Date.now(),
        };
        active = run;
        void runSession(run, body, fixture);
        return Response.json(startResult(run), { status: 201 });
      }

      const target = active?.sessionId === sessionId ? active : finishedBuffers.get(sessionId);
      if (!target) {
        if (req.method === "DELETE") return Response.json({ ok: true });
        return Response.json({ error: "not_found" }, { status: 404 });
      }

      if (action === "feed" && req.method === "GET") {
        if (active?.sessionId === sessionId) active.lastPullMs = Date.now();
        const afterSeq = Number(url.searchParams.get("after") || 0);
        const waitSec = Math.max(0, Math.min(25, Number(url.searchParams.get("wait") || 0)));
        const events = await target.buffer.waitForEvents(afterSeq, waitSec * 1000);
        return Response.json({ bootId: BOOT_ID, state: target.state, events });
      }

      if (audioSeq !== null && req.method === "GET") {
        const chunk = target.buffer.getAudio(audioSeq);
        if (!chunk) return Response.json({ error: "not_found" }, { status: 404 });
        return new Response(chunk.bytes as Uint8Array<ArrayBuffer>, {
          headers: { "content-type": chunk.contentType },
        });
      }

      if (action === "ack" && req.method === "POST") {
        const { seq } = (await req.json().catch(() => ({ seq: 0 }))) as { seq?: number };
        if (typeof seq === "number") target.buffer.ack(seq);
        return Response.json({ ok: true });
      }

      if (action === "leave" && req.method === "POST") {
        if (active?.sessionId === sessionId) {
          active.cancelled = true;
          active.state = "leaving";
          active.wakeLoop?.();
          await active.media?.shutdown();
        }
        return Response.json({ ok: true });
      }

      if (!action && audioSeq === null && req.method === "DELETE") {
        if (active?.sessionId === sessionId) {
          active.cleanup = true;
          active.cancelled = true;
          active.wakeLoop?.();
          await active.media?.shutdown();
        }
        finishedBuffers.get(sessionId)?.buffer.clear();
        finishedBuffers.delete(sessionId);
        return Response.json({ ok: true });
      }

      return Response.json({ error: "method_not_allowed" }, { status: 405 });
    },
  });
}

if (import.meta.main) {
  const srv = startMeetingBotServer();
  console.log(`meeting-bot (${WORKER_ID}) listening on :${srv.port}`);
}
