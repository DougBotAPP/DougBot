import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ACCOUNT_FILE, holdsSignIn } from "./account";
import { ensurePulseNullSink, SpeakerAudioCapturer } from "./audio";
import { ensureDougBotLogoY4m } from "./avatar";
import { SessionBuffer } from "./buffer";
import { type BrowserHandle, launchMeetingBrowser } from "./chrome";
import { googleMeetDriver } from "./drivers/google-meet";
import { microsoftTeamsDriver } from "./drivers/microsoft-teams";
import type { DriverFailureDetail, MeetingPlatformDriver } from "./drivers/types";
import { CHAT_LOST_TIMEOUT_MS, nextLateJoinRepostAt, ParticipantTracker, UNREADABLE_LIST_REPOST_MS } from "./gate";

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

interface ActiveRun {
  sessionId: string;
  state: string;
  buffer: SessionBuffer;
  cancelled: boolean;
  lastPullMs: number;
  browser: BrowserHandle | null;
  capturer: SpeakerAudioCapturer | null;
  startedAtMs: number;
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

async function runSession(
  run: ActiveRun,
  req: {
    platform: "google_meet" | "microsoft_teams";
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
  },
) {
  const driver = DRIVERS[req.platform];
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

  const sinkMonitor = await ensurePulseNullSink("dougbot_meeting");
  // Checked before anyone is asked to let it in: a bot that hears nothing has no business in the room.
  if (!sinkMonitor) {
    fail("media_unreachable", 0);
    if (active === run) {
      finishedBuffers.set(run.sessionId, { state: run.state, buffer: run.buffer, finishedAtMs: Date.now() });
      active = null;
    }
    return;
  }
  const logoPath = req.useLogoCamera !== false ? await ensureDougBotLogoY4m(LOGO_Y4M_PATH).catch(() => null) : null;
  const displayNum = 90 + Math.floor(Math.random() * 60);
  const debugPort = 19200 + Math.floor(Math.random() * 500);

  const setState = (state: string, reason?: string) => {
    // A knock tried again is still the same "joining": the card has nothing new to say.
    if (run.state === state && !reason && run.buffer.lastSeq > 0) return;
    run.state = state;
    run.buffer.push({ kind: "state_changed", state, ...(reason ? { reason } : {}) });
    logStep(run, state, { reason });
  };

  try {
    run.browser = await launchMeetingBrowser({
      proxyUrl: PROXY_URL,
      proxyUser: req.proxyUser,
      proxyPass: req.proxyPass,
      displayNum,
      debugPort,
      pulseSink: "dougbot_meeting",
      logoY4mPath: logoPath,
      accountFile: req.platform === "google_meet" ? ACCOUNT_FILE : undefined,
    });

    const browser = run.browser;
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
      await driver.leaveCall(browser);
      if (run.cancelled) over(0);
      else fail(serverGone() ? "bridge_lost" : joined.reason, 0, serverGone() ? undefined : joined.detail);
      return;
    }

    const joinedAtMs = Date.now();
    const seconds = () => Math.round((Date.now() - joinedAtMs) / 1000);
    const tracker = new ParticipantTracker();
    // Who is here before the notice reads it; whoever comes after it gets one of their own.
    const first = await driver.observeRoom(browser, req.sessionCode, joinedAtMs).catch(() => null);
    if (first) tracker.seed(first.participants, first.totalCount);
    // Transparency Gate (fail-closed): audio capture process does NOT exist before confirmation!
    const gate = await driver.postAndConfirmNotice(browser, req.transparencyNotice, req.sessionCode);
    if (!gate.ok) {
      await driver.leaveCall(browser);
      fail(gate.reason, 0);
      return;
    }

    // Told to leave while it said who it was: it goes without having listened.
    if (run.cancelled) {
      await driver.leaveCall(browser);
      over(0);
      return;
    }

    let lastNoticeMs = Date.now();
    run.buffer.push({ kind: "transparency_posted", code: req.sessionCode });
    setState("live");
    // Only now, with the notice in the chat, does anything listen.
    run.capturer = new SpeakerAudioCapturer(sinkMonitor, {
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
    });
    run.capturer.start();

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
    let pausedSinceMs: number | null = null;
    const hardDeadlineMs = Date.now() + req.maxDurationSec * 1000;

    while (!run.cancelled) {
      const now = Date.now();
      if (now >= hardDeadlineMs) {
        await driver.leaveCall(browser);
        fail("limit", seconds());
        return;
      }
      if (serverGone()) {
        await driver.leaveCall(browser);
        fail("bridge_lost", seconds());
        return;
      }

      // One reading is not the truth: a page busy or redrawing itself must not end a meeting people are in.
      let observeErr: string | undefined;
      const snap = await driver.observeRoom(browser, req.sessionCode, joinedAtMs).catch((err) => {
        observeErr = err instanceof Error ? err.name : "Error";
        return null;
      });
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
        await driver.leaveCall(browser);
        break;
      }

      // Continuous chat readability gate: 30 s unreadable -> fail closed and leave
      if (!snap.chat.chatReadable) {
        if (chatLostSinceMs === null) chatLostSinceMs = now;
        run.capturer?.setPaused(true);
        if (run.state !== "paused") setState("paused", "chat_lost");
        if (now - chatLostSinceMs >= CHAT_LOST_TIMEOUT_MS) {
          await driver.leaveCall(browser);
          fail("chat_lost", seconds());
          return;
        }
      } else {
        chatLostSinceMs = null;
        if (run.state === "paused" && pausedSinceMs === null) {
          run.capturer?.setPaused(false);
          setState("live");
        }
      }

      if (snap.activeSpeaker) {
        run.capturer?.observeSpeaker(snap.activeSpeaker);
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

      if (needsLateRepost || needsFallbackRepost) {
        const repost = await driver.postAndConfirmNotice(browser, req.transparencyNotice, req.sessionCode);
        if (repost.ok) {
          lastNoticeMs = Date.now();
          pendingLateJoinAtMs = null;
          pausedSinceMs = null;
          run.capturer?.setPaused(false);
          if (run.state === "paused") setState("live");
          run.buffer.push({
            kind: "transparency_reposted",
            code: req.sessionCode,
            trigger: needsLateRepost ? "late_join" : "periodic_fallback",
          });
        } else {
          run.capturer?.setPaused(true);
          if (pausedSinceMs === null) pausedSinceMs = now;
          if (run.state !== "paused") setState("paused", repost.reason);
          if (now - pausedSinceMs >= 120_000) {
            await driver.leaveCall(browser);
            fail(repost.reason, seconds());
            return;
          }
        }
      }

      // Empty room auto-leave (<= 1 participant means only the bot remains)
      if (snap.totalCount > 0 && snap.totalCount <= 1) {
        if (aloneSinceMs === null) aloneSinceMs = now;
        if (now - aloneSinceMs >= req.emptyRoomTimeoutSec * 1000) {
          await driver.leaveCall(browser);
          break;
        }
      } else {
        aloneSinceMs = null;
      }

      // Memory watchdog: reload tab once if PSS crosses threshold
      const pss = await browser.pssMb();
      if (pss >= MEMORY_RELOAD_MB && !reloadedOnce) {
        reloadedOnce = true;
        const reloadStart = now - joinedAtMs;
        run.capturer?.setPaused(true);
        logStep(run, "tab_reload", { pss: Math.round(pss) });
        // A fresh page is outside the call: the bot goes in and says who it is all over again.
        await driver.leaveCall(browser);
        const back = await driver.joinAndWaitLobby(
          browser,
          joinInput,
          () => {},
          () => run.cancelled,
        );
        if (run.cancelled) break;
        const regate = back.ok
          ? await driver.postAndConfirmNotice(browser, req.transparencyNotice, req.sessionCode)
          : back;
        if (!regate.ok) {
          await driver.leaveCall(browser);
          fail(regate.reason, seconds());
          return;
        }
        lastNoticeMs = Date.now();
        run.buffer.push({
          kind: "gap_marked",
          reason: "tab_reloaded",
          startMs: reloadStart,
          endMs: Date.now() - joinedAtMs,
        });
        run.capturer?.setPaused(false);
      }

      await Bun.sleep(1000);
    }

    await run.capturer?.stop();
    await driver.leaveCall(browser);
    over(seconds());
  } catch (error) {
    // The message only: a page's own error can carry its address.
    logStep(run, "error", {
      error: String(error)
        .replace(/https?:\/\/\S+/g, "[link]")
        .slice(0, 200),
    });
    fail("network", Math.round((Date.now() - run.startedAtMs) / 1000));
  } finally {
    await run.capturer?.stop().catch(() => {});
    await run.browser?.close().catch(() => {});
    run.capturer = null;
    run.browser = null;
    if (active?.sessionId === run.sessionId) {
      finishedBuffers.set(run.sessionId, { state: run.state, buffer: run.buffer, finishedAtMs: Date.now() });
      active = null;
    }
    pruneFinished();
  }
}

export function startMeetingBotServer(port = Number(process.env.PORT || 8092)) {
  return Bun.serve({
    hostname: process.env.HOST || "0.0.0.0",
    port,
    // Past the longest feed wait (25 s): Bun's own 10 s cuts a pull of a quiet call, which reads as a bot gone.
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/health") {
        return Response.json({
          protocolVersion: PROTOCOL_VERSION,
          workerId: WORKER_ID,
          bootId: BOOT_ID,
          busy: active !== null,
          activeSessionId: active?.sessionId ?? null,
          platforms: ["google_meet", "microsoft_teams"],
          // Whether Meet will see an account or a guest: what decides who answers for a call (the server's own bot or
          // DougBot's), and what tells an operator that the sign-in is over.
          account: holdsSignIn(ACCOUNT_FILE),
        });
      }

      const sessionMatch = /^\/v1\/sessions\/([^/]+)(?:\/(feed|ack|leave)|\/audio\/(\d+))?$/.exec(url.pathname);
      if (!sessionMatch?.[1]) return Response.json({ error: "not_found" }, { status: 404 });
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2];
      const audioSeq = sessionMatch[3] ? Number(sessionMatch[3]) : null;

      if (!action && audioSeq === null && req.method === "PUT") {
        if (active && active.sessionId !== sessionId) {
          return Response.json({ error: "busy", activeSessionId: active.sessionId }, { status: 409 });
        }
        if (active && active.sessionId === sessionId) {
          return Response.json({ workerId: WORKER_ID, bootId: BOOT_ID, state: active.state });
        }
        const body = (await req.json()) as Parameters<typeof runSession>[1];
        const run: ActiveRun = {
          sessionId,
          state: "joining",
          buffer: new SessionBuffer(),
          cancelled: false,
          lastPullMs: Date.now(),
          browser: null,
          capturer: null,
          startedAtMs: Date.now(),
        };
        active = run;
        void runSession(run, body);
        return Response.json({ workerId: WORKER_ID, bootId: BOOT_ID, state: run.state }, { status: 201 });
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
        }
        return Response.json({ ok: true });
      }

      if (!action && audioSeq === null && req.method === "DELETE") {
        if (active?.sessionId === sessionId) active.cancelled = true;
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
