import { randomUUID } from "node:crypto";
import { type AgentScope, htmlToText, MEETING_MEDIA_DEFAULTS, STREAM_CLOSE } from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  type ArtifactActor,
  type ArtifactContent,
  type ArtifactDetailView,
  fileBytesById,
  getArtifact,
} from "./artifacts";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { getDashboard } from "./dashboards/service";
import { desktopTarget, desktopWatchRefusal } from "./desktop";
import { checkGuardrailDlp, checkGuardrailPause } from "./guardrails";
import type { MachineHub } from "./machine-hub";
import { getMachine } from "./machines";
import { dashboardCard, documentCard } from "./meeting-cards";
import {
  isBackpressure,
  isStale,
  type MeetingMediaLink,
  type MeetingMediaRefusal,
  type MeetingSessionRow,
  type MeetingStopDeps,
  mediaLinkOf,
  mediaRefusal,
  pause,
  readMeetingSession,
  refreshMeetingLive,
  renewedSession,
} from "./meeting-live";
import { isMeetingFrame, MeetingMediaError, openMeetingVideo, svgFrame, toMeetingFrame } from "./meeting-media";
import { dashboardsInMeeting, filesInMeeting, type MeetingScope, meetingScopeOfSession } from "./meeting-scope";
import { cancelStaleSpeechForTurn } from "./meeting-speech";
import type { MeetingDeps } from "./meetings";
import { soleReader } from "./right-hand";

const { meetingSessions, meetingTurns } = schema;

/**
 * What the assistant presents in an external call (docs/adr/doug-0238-meeting-live-assistant.md): its computer's
 * screen or browser, a Drive file or a dashboard, turned here into pictures of 1280×720 and pushed to the worker. The
 * worker's browser never opens a file or a page of the workspace, and nobody's own computer is ever shown.
 */

export type MeetingScreenSource = "vm_desktop" | "vm_browser" | "artifact" | "dashboard";
export const MEETING_SCREEN_SOURCES: readonly MeetingScreenSource[] = [
  "vm_desktop",
  "vm_browser",
  "artifact",
  "dashboard",
];

/** What `captureDesktop` is asked: whose screen, already checked, and where it runs when this server knows. */
export interface MeetingCaptureRequest {
  orgId: string;
  agentId: string;
  /** Whose seat of the right hand it is; with `shared`, the workspace's. */
  viewerId: string;
  shared: boolean;
  source: "vm_desktop" | "vm_browser";
  machineId: string | null;
  signal: AbortSignal;
}

export type ShareScreenResult =
  | { ok: true; shareId: string; label: string }
  | { ok: false; reason: MeetingMediaRefusal | "not_found" | "not_allowed"; message: string };

/** The computer's screen, a frame every half second. */
const CAPTURE_MS = 500;
/** The worker ends a share it got no picture of for 10 s: a still one is sent again well before. */
const KEEPALIVE_MS = 3500;
/** What is written (a dashboard, a document) is read again this often while it is shown. */
const REDRAW_MS = 15_000;
/** Whether the share is still the session's, and may still be seen. */
const RECHECK_MS = 2000;
const ACCESS_MS = 30_000;
/** A computer that stops answering for this long ends the share. */
const CAPTURE_LOST_MS = 20_000;
const VIDEO_FPS = 8;
const VIDEO_BYTES = 300 * 1024 * 1024;
const DASHBOARD_TIME_FMT = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  hour: "2-digit",
  minute: "2-digit",
});

class ShareRefusal extends Error {
  constructor(
    readonly reason: Exclude<ShareScreenResult, { ok: true }>["reason"],
    message: string,
  ) {
    super(message);
  }
}

/** What a source draws with. */
interface Stage {
  signal: AbortSignal;
  frame(jpeg: Uint8Array): Promise<void>;
  sound(pcm: Uint8Array): Promise<void>;
}

interface Prepared {
  label: string;
  audio: boolean;
  first: Uint8Array;
  /** Whether it may still be shown; asked again while it is. */
  allowed(): Promise<boolean>;
  /** How often `allowed` is asked: someone taking the computer's control hides it at once. */
  allowedMs: number;
  /** Goes on after the first picture until it is stopped. */
  run(stage: Stage): Promise<void>;
  close?(): Promise<void>;
}

// ── What is shown ────────────────────────────────────────────────────────────

/** The words that may be shown of `text`; a workspace whose DLP holds them refuses the share. */
async function shownText(deps: MeetingDeps, session: MeetingSessionRow, text: string): Promise<string> {
  const verdict = await checkGuardrailDlp(deps.db, session.orgId, text, {
    target: { type: "meeting_session", id: session.id },
    agentId: session.agentId,
    channelId: session.channelId,
  });
  if (verdict.text === null) {
    throw new ShareRefusal("blocked", "The workspace's data protection holds this: it can't be shown in the call.");
  }
  return verdict.text;
}

/** A still picture, sent again so the call keeps it; `redraw` makes it anew now and then. */
async function hold(stage: Stage, first: Uint8Array, redraw?: () => Promise<Uint8Array>) {
  let shown = first;
  let drawn = Date.now();
  while (!stage.signal.aborted) {
    await pause(KEEPALIVE_MS, stage.signal);
    if (redraw && Date.now() - drawn >= REDRAW_MS) {
      drawn = Date.now();
      // One that fails keeps the last one up.
      shown = await redraw().catch(() => shown);
    }
    if (!stage.signal.aborted) await stage.frame(shown);
  }
}

const seatRefusals: Record<string, string> = {
  someone_in_control: "Someone is in control of that computer now, so its screen can't be shown.",
  no_computer: "The right hand has no computer in this workspace to show.",
  no_home: "The right hand has no computer in this workspace to show.",
  no_desktop: "The right hand has no screen on its computer.",
  offline: "The right hand's computer is offline.",
};

async function computerSource(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  scope: MeetingScope,
  source: "vm_desktop" | "vm_browser",
  own: boolean,
  signal: AbortSignal,
): Promise<Prepared> {
  const viewerId = scope.sponsorId!;
  const hub: MachineHub | null = deps.machines ?? null;
  if (!hub && !deps.captureDesktop) {
    throw new ShareRefusal("unsupported", "This server has no computer to show in a call.");
  }
  // A person's own place on the computer has their sign-ins: a voice in the call reaches it only when nobody else
  // reads this conversation. Anywhere else what is shown is the workspace's shared one.
  const theirs = own || (await soleReader(deps.db, session.channelId, session.agentId)) === viewerId;
  let found: { machineId: string | null; agent: AgentScope | null; shared: boolean } | null = null;
  let why = "";
  for (const shared of theirs ? [false, true] : [true]) {
    const at = { userId: viewerId, orgId: session.orgId, agentId: session.agentId, shared };
    const refusal = await desktopWatchRefusal(deps.db, at);
    if (refusal) {
      why ||= refusal;
      continue;
    }
    if (!hub) {
      found = { machineId: null, agent: null, shared };
      break;
    }
    const target = await desktopTarget(
      deps.db,
      hub,
      session.orgId,
      session.agentId,
      "desktop",
      viewerId,
      undefined,
      false,
      shared,
    );
    if ("refused" in target) {
      why ||= target.refused === STREAM_CLOSE.unreachable ? "offline" : target.reason;
      continue;
    }
    const machine = await getMachine(deps.db, session.orgId, target.machineId);
    // A person's own Mac or PC is never shown, whoever asks: only the workspace's computers.
    if (!target.agent || !machine || (machine.kind === "connected" && machine.executors?.mode !== "system")) {
      why ||= "no_computer";
      continue;
    }
    found = { machineId: target.machineId, agent: target.agent, shared };
    break;
  }
  if (!found) {
    throw new ShareRefusal("not_allowed", seatRefusals[why] ?? "The right hand's screen can't be shown now.");
  }
  const { machineId, agent, shared } = found;
  const capture = async (stop: AbortSignal): Promise<Uint8Array | null> => {
    if (deps.captureDesktop) {
      return deps.captureDesktop({
        orgId: session.orgId,
        agentId: session.agentId,
        viewerId,
        shared,
        source,
        machineId,
        signal: stop,
      });
    }
    if (!hub || !machineId || !agent) return null;
    // Always capture via `desktop.capture` for both `vm_desktop` and `vm_browser`: `browser.capture` overlays numbered
    // judge bounding boxes meant for models, never for human meeting participants.
    const shot = await hub.call<"desktop.capture">(
      machineId,
      { op: "desktop.capture", agent },
      { signal: stop, timeoutMs: 10_000 },
    );
    return shot.data ? new Uint8Array(Buffer.from(shot.data, "base64")) : null;
  };
  if (!deps.captureDesktop && hub && machineId && agent) {
    await hub.call<"desktop.session.start">(
      machineId,
      { op: "desktop.session.start", agent },
      { signal, timeoutMs: 45_000 },
    );
  }
  const picture = await capture(signal);
  if (!picture) throw new ShareRefusal("failed", "The computer's screen couldn't be read now.");
  const first = await toMeetingFrame(picture, { asIs: true, signal });
  return {
    // Both `vm_desktop` and `vm_browser` capture the agent's full VM screen (never judge-annotated `browser.capture`).
    label: "Computador do Doug",
    audio: false,
    first,
    allowedMs: RECHECK_MS,
    allowed: async () => {
      if (!shared && !own && (await soleReader(deps.db, session.channelId, session.agentId)) !== viewerId) {
        return false;
      }
      return (
        (await desktopWatchRefusal(deps.db, {
          userId: viewerId,
          orgId: session.orgId,
          agentId: session.agentId,
          shared,
        })) === null
      );
    },
    async run(stage) {
      let last = first;
      let sent = Date.now();
      let seen = Date.now();
      while (!stage.signal.aborted) {
        const began = Date.now();
        const next = await capture(stage.signal)
          .then((bytes) => (bytes ? toMeetingFrame(bytes, { asIs: true, signal: stage.signal }) : null))
          .catch(() => null);
        if (stage.signal.aborted) return;
        if (next) {
          seen = Date.now();
          last = next;
        } else if (Date.now() - seen > CAPTURE_LOST_MS) {
          throw new Error("the computer stopped answering");
        }
        if (next || Date.now() - sent > KEEPALIVE_MS) {
          await stage.frame(last);
          sent = Date.now();
        }
        await pause(CAPTURE_MS - (Date.now() - began), stage.signal);
      }
    },
  };
}

/** The words of a live file's preview, in the order they are kept: enough for a card, whatever its kind. */
function wordsIn(value: unknown, out: string[] = []): string[] {
  if (out.length >= 80 || !value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    // A spreadsheet's rows.
    if (value.length > 0 && value.every((cell) => typeof cell === "string")) {
      const row = value.filter(Boolean).join("  |  ");
      if (row) out.push(row);
    } else for (const item of value) wordsIn(item, out);
    return out;
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      if (["text", "title", "label", "value", "caption", "markdown", "name"].includes(key) && item.trim())
        out.push(item);
    } else wordsIn(item, out);
  }
  return out;
}

/** A file as words for a card; null when it has none to show. */
function wordsOf(content: ArtifactContent): string | null {
  switch (content.kind) {
    case "document":
      return content.markdown;
    case "table":
      return [content.columns, ...content.rows.slice(0, 40)].map((row) => row.join("  |  ")).join("\n");
    case "diagram":
      return content.mermaid;
    case "html":
      return htmlToText(content.html);
    case "file":
      return content.text ?? null;
    case "poll":
      return [`# ${content.question}`, ...content.options.map((o) => `- ${o}`)].join("\n");
    case "block":
      if (content.html) return htmlToText(content.html);
      return content.spec ? wordsIn(content.spec).join("\n") : null;
    default:
      return wordsIn(content).join("\n") || null;
  }
}

const KIND_LABEL: Partial<Record<ArtifactContent["kind"], string>> = {
  document: "Documento",
  table: "Tabela",
  spreadsheet: "Planilha",
  slides: "Apresentação",
  canvas: "Canvas",
  html: "Mockup",
  diagram: "Diagrama",
};

async function artifactSource(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  scope: MeetingScope,
  artifactId: string,
  includeAudio: boolean,
  signal: AbortSignal,
): Promise<Prepared> {
  const { artifacts } = deps;
  if (!artifacts) throw new ShareRefusal("unsupported", "This server keeps no files to show.");
  const allowed = async () => (await filesInMeeting(deps.db, session.orgId, scope, [artifactId])).has(artifactId);
  // Said alike whether it doesn't exist or isn't theirs to show.
  if (!(await allowed())) {
    throw new ShareRefusal(
      "not_found",
      "No such file here, or not everyone in this conversation may see it: move it to this conversation first.",
    );
  }
  const actor: ArtifactActor = { type: "person", userId: scope.sponsorId! };
  const read = (): Promise<ArtifactDetailView> => getArtifact(artifacts, actor, session.orgId, artifactId);
  const file = await read();
  const label = await shownText(deps, session, file.title);
  const base = { label, allowed, allowedMs: ACCESS_MS };

  if (file.content.kind === "file") {
    const type = file.content.contentType;
    if (type.startsWith("image/") || type.startsWith("video/")) {
      if (file.content.size > VIDEO_BYTES) throw new ShareRefusal("failed", "The file is too big to show in a call.");
      const bytes = (await fileBytesById(artifacts, session.orgId, artifactId))?.bytes;
      if (!bytes) throw new ShareRefusal("not_found", "The file's content is gone.");
      if (type.startsWith("video/")) {
        const video = await openMeetingVideo(bytes, { fps: VIDEO_FPS, audio: includeAudio, signal });
        let opening: IteratorResult<Uint8Array>;
        try {
          const timeout = new Promise<never>((_, reject) => {
            const timer = setTimeout(() => reject(new Error("Video first frame timed out.")), 15_000);
            const onAbort = () => {
              clearTimeout(timer);
              reject(new Error("Video preparation cancelled."));
            };
            signal.addEventListener("abort", onAbort, { once: true });
          });
          opening = await Promise.race([video.frames.next(), timeout]);
        } catch {
          await video.close();
          throw new ShareRefusal(
            signal.aborted ? "cancelled" : "failed",
            signal.aborted ? REFUSAL_WORDS.cancelled : "The video couldn't be read.",
          );
        }
        if (opening.done) {
          await video.close();
          throw new ShareRefusal("failed", "The video couldn't be read.");
        }
        return {
          ...base,
          audio: includeAudio,
          first: opening.value,
          close: () => video.close(),
          run: (stage) => playVideo(stage, video, opening.value),
        };
      }
      const first = await toMeetingFrame(bytes, { signal });
      return { ...base, audio: false, first, run: (stage) => hold(stage, first) };
    }
  }

  const draw = async (one: ArtifactDetailView): Promise<Uint8Array> => {
    const { content } = one;
    const words = wordsOf(content);
    const shown = words === null ? null : await shownText(deps, session, words.slice(0, 20_000));
    // A page drawn by a browser renders raw HTML (including CSS `content:`, input values and content beyond 20k chars),
    // so only render via headless browser when raw HTML itself passes DLP unmodified and contains no meta-refresh/file URI.
    if (
      content.kind === "html" &&
      deps.renderHtmlFrame &&
      shown === words?.slice(0, 20_000) &&
      content.html.length <= 200_000 &&
      !/<meta[^>]*http-equiv\s*=\s*["']?refresh/i.test(content.html) &&
      !/file:\/\//i.test(content.html)
    ) {
      const rawVerdict = await checkGuardrailDlp(deps.db, session.orgId, content.html, {
        target: { type: "meeting_session", id: session.id },
        agentId: session.agentId,
        channelId: session.channelId,
      });
      if (rawVerdict.text === null) {
        throw new ShareRefusal("blocked", "The workspace's data protection holds this: it can't be shown in the call.");
      }
      if (rawVerdict.action === null && rawVerdict.text === content.html) {
        const page = await deps
          .renderHtmlFrame({ html: content.html, width: 1280, height: 720, signal })
          .catch(() => null);
        if (page) return toMeetingFrame(page, { asIs: true, signal });
      }
    }
    return svgFrame(
      documentCard({
        title: label,
        kind: KIND_LABEL[content.kind] ?? "Arquivo",
        body: shown || "Este arquivo não tem uma prévia para mostrar aqui. Ele está no Drive da equipe.",
      }),
      signal,
    );
  };
  const first = await draw(file);
  return { ...base, audio: false, first, run: (stage) => hold(stage, first, async () => draw(await read())) };
}

/** Plays a video at its own speed, its sound a little ahead; then keeps its last picture up. */
async function playVideo(stage: Stage, video: Awaited<ReturnType<typeof openMeetingVideo>>, opening: Uint8Array) {
  const began = performance.now();
  const until = (ms: number) => pause(began + ms - performance.now(), stage.signal);
  const pictures = async () => {
    let last = opening;
    let i = 1;
    for await (const frame of video.frames) {
      if (stage.signal.aborted) return last;
      const due = (i++ * 1000) / VIDEO_FPS;
      await until(due);
      if (!isMeetingFrame(frame)) continue;
      last = frame;
      // Behind by more than two pictures: this one is let go, so the picture stays with the sound.
      if (performance.now() - began - due < 2000 / VIDEO_FPS) await stage.frame(frame);
    }
    return last;
  };
  const sound = async () => {
    if (!video.sound) return;
    let ms = 0;
    for await (const chunk of video.sound) {
      if (stage.signal.aborted) return;
      await until(ms - 400);
      await stage.sound(chunk);
      ms += (chunk.byteLength / 2 / MEETING_MEDIA_DEFAULTS.sampleRate) * 1000;
    }
  };
  const [last] = await Promise.all([pictures(), sound()]);
  if (!stage.signal.aborted) {
    await stage.frame(last);
    await hold(stage, last);
  }
}

async function dashboardSource(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  scope: MeetingScope,
  dashboardId: string,
  signal: AbortSignal,
): Promise<Prepared> {
  const boards = deps.dashboards ?? (deps.pubsub ? { db: deps.db, pubsub: deps.pubsub } : null);
  if (!boards) throw new ShareRefusal("unsupported", "This server has no dashboards to show.");
  const allowed = async () =>
    (await dashboardsInMeeting(deps.db, session.orgId, scope, [dashboardId])).has(dashboardId);
  if (!(await allowed())) {
    throw new ShareRefusal("not_found", "No such dashboard here, or not everyone in this conversation may see it.");
  }
  const draw = async () => {
    const board = await getDashboard(boards, scope.sponsorId!, session.orgId, dashboardId);
    const widgets = board.widgets.filter((w) => !w.draft).map((w) => ({ title: w.title, spec: w.spec }));
    const kept = { title: board.title || "Painel", widgets };
    // Checked as one text, and drawn from it: what the workspace redacts is redacted in the picture.
    let shown: typeof kept;
    const text = await shownText(deps, session, JSON.stringify(kept));
    try {
      shown = JSON.parse(text) as typeof kept;
    } catch {
      // What was redacted was a number of a widget: there is nothing to draw in its place.
      throw new ShareRefusal("blocked", REFUSAL_WORDS.blocked);
    }
    return {
      title: shown.title,
      first: await svgFrame(dashboardCard({ ...shown, at: DASHBOARD_TIME_FMT.format(new Date()) }), signal),
    };
  };
  const { title, first } = await draw();
  return {
    label: title,
    audio: false,
    first,
    allowed,
    allowedMs: ACCESS_MS,
    run: (stage) => hold(stage, first, async () => (await draw()).first),
  };
}

// ── Showing it ───────────────────────────────────────────────────────────────

interface Pump {
  shareId: string;
  stop: AbortController;
  done: Promise<void>;
  /** Stops this local pump without tearing down the worker's live presentation (used for seamless in-place swap). */
  replace: () => Promise<void>;
}
const pumps = new Map<string, Pump>();
/** One start at a time per session: the next stops what the last put up. */
const starting = new Map<string, Promise<unknown>>();
/** What stops the ones still being drawn: "stop sharing" or a newer screen turn aborts them before they go live. */
const preparing = new Map<string, Set<{ turnId: string | null; stop: AbortController }>>();

/** Aborts in-flight screen share preparations for `sessionId` (optionally sparing `keepTurnId`). */
export function abortSessionScreenPreparations(sessionId: string, keepTurnId?: string | null): void {
  for (const entry of preparing.get(sessionId) ?? []) {
    if (keepTurnId && entry.turnId === keepTurnId) continue;
    entry.stop.abort();
  }
}

/** Takes the share off the session, once; null when another took it off or put another up. */
async function clearShare(
  deps: MeetingStopDeps,
  sessionId: string,
  shareId: string,
): Promise<MeetingSessionRow | null> {
  const [row] = await deps.db
    .update(meetingSessions)
    .set({ screenShare: null, updatedAt: new Date() })
    .where(and(eq(meetingSessions.id, sessionId), sql`${meetingSessions.screenShare}->>'shareId' = ${shareId}`))
    .returning();
  return row ?? null;
}

async function endShare(
  deps: MeetingStopDeps,
  session: MeetingSessionRow,
  shareId: string,
  reason: string,
  /** The worker already ended it. */
  gone = false,
): Promise<boolean> {
  const share = session.screenShare?.shareId === shareId ? session.screenShare : null;
  const cleared = await clearShare(deps, session.id, shareId);
  const link = mediaLinkOf(deps.bridge, cleared ?? session);
  if (link && !gone) await link.media.stopScreen(link.workerUrl, session.id, shareId, link.auth).catch(() => {});
  if (!cleared) return false;
  await recordAudit(deps.db, {
    orgId: session.orgId,
    actor: { type: "agent", id: session.agentId },
    action: "meeting.screen_share_stopped",
    target: { type: "meeting_session", id: session.id },
    details: { shareId, reason, ...(share ? { source: share.source } : {}) },
    channelId: session.channelId,
  }).catch(() => {});
  await refreshMeetingLive(deps, session.id);
  return true;
}

function startPump(
  deps: MeetingDeps,
  session: MeetingSessionRow,
  link: MeetingMediaLink,
  shareId: string,
  source: Prepared,
  stop: AbortController,
) {
  const { signal } = stop;
  const began = performance.now();
  let frames = 0;
  let sounds = 0;
  let checked = Date.now();
  let allowed = Date.now();
  let over = "ended";
  const quit = (reason: string) => {
    over = reason;
    stop.abort();
  };
  /** Another server ended it, or it may not be seen any more. */
  const check = async () => {
    if (Date.now() - checked < RECHECK_MS) return;
    checked = Date.now();
    const now = await readMeetingSession(deps, session.orgId, session.id);
    if (!now || now.status !== "live" || now.screenShare?.shareId !== shareId) return quit("replaced");
    if (await checkGuardrailPause(deps.db, session.orgId, { agentId: session.agentId, personWaiting: false })) {
      return quit("paused");
    }
    if (Date.now() - allowed < source.allowedMs) return;
    allowed = Date.now();
    if (!(await source.allowed())) quit("not_allowed");
  };
  const at = () => Math.max(0, Math.round(performance.now() - began));
  const stage: Stage = {
    signal,
    async frame(jpeg) {
      // Checked before, never after: a picture that may not be seen doesn't leave.
      await check();
      if (signal.aborted) return;
      try {
        await link.media.pushScreenFrame(link.workerUrl, session.id, shareId, frames, jpeg, {
          ...link.auth,
          ptsMs: at(),
        });
        frames += 1;
      } catch (error) {
        // The worker is still drawing the last one: the next picture takes this one's place.
        if (!isBackpressure(error)) throw error;
      }
    },
    async sound(pcm) {
      for (let tries = 0; !signal.aborted; tries++) {
        try {
          await link.media.pushScreenPcm(link.workerUrl, session.id, shareId, sounds, pcm, {
            ...link.auth,
            ptsMs: at(),
          });
          sounds += 1;
          return;
        } catch (error) {
          if (!isBackpressure(error)) throw error;
          if (tries >= 5) return;
          await pause(100, signal);
        }
      }
    },
  };
  const done = (async () => {
    try {
      await stage.frame(source.first);
      await source.run(stage);
    } catch (error) {
      if (!signal.aborted) {
        over = isStale(error) ? "worker_ended" : "failed";
        deps.log?.warn("meeting screen share ended", { sessionId: session.id, error: String(error) });
      }
    } finally {
      stop.abort();
      await source.close?.().catch(() => {});
      if (pumps.get(session.id)?.shareId === shareId) pumps.delete(session.id);
      await endShare(deps, session, shareId, over, over === "replaced").catch(() => {});
    }
  })();
  pumps.set(session.id, {
    shareId,
    stop,
    done,
    replace: async () => {
      over = "replaced";
      stop.abort();
      await done;
    },
  });
}

const REFUSAL_WORDS: Record<MeetingMediaRefusal, string> = {
  not_live: "The bot isn't in the call now.",
  not_interactive: "This session only listens: it was started without voice and screen.",
  unsupported: "The bot in this call can't show a screen.",
  paused: "This workspace's agents are paused.",
  no_voice: "No voice engine.",
  blocked: "The workspace's data protection holds this.",
  cancelled: "It was stopped.",
  superseded: "Replaced by a newer screen or request.",
  barge_in: "Interrupted by a participant speaking over you.",
  failed: "The screen couldn't be shared now.",
};
export const meetingRefusalWords = (reason: MeetingMediaRefusal) => REFUSAL_WORDS[reason];

export interface ShareScreenInput {
  session: MeetingSessionRow;
  source: MeetingScreenSource;
  artifactId?: string | null;
  dashboardId?: string | null;
  label?: string | null;
  /** The person asking it themselves; absent for a voice in the call, which gets only what everyone there may see. */
  actorUserId?: string | null;
  /** A video's own sound (default: where the bot can play it). */
  includeAudio?: boolean;
  /** Meeting turn owning this share: any lingering speech from older turns is cancelled as soon as this view goes live. */
  turnId?: string | null;
}

/**
 * Presents one thing in the call, in place of whatever was presented. It is drawn, and checked against the sponsor,
 * everyone who reads the session's conversation and the workspace's DLP, before anything is put up; then its pictures
 * go on until it is stopped, the call ends or it may no longer be seen.
 */
export async function startMeetingScreenShare(deps: MeetingDeps, input: ShareScreenInput): Promise<ShareScreenResult> {
  const { id } = input.session;
  const before = starting.get(id) ?? Promise.resolve();
  const stop = new AbortController();
  const entry = { turnId: input.turnId ?? null, stop };
  const waiting = preparing.get(id) ?? new Set();
  preparing.set(id, waiting.add(entry));
  const mine = before.then(() => share(deps, input, stop));
  const kept = mine.catch(() => {});
  starting.set(id, kept);
  try {
    return await mine;
  } catch (error) {
    if (error instanceof ShareRefusal) return { ok: false, reason: error.reason, message: error.message };
    if (stop.signal.aborted) return { ok: false, reason: "cancelled", message: REFUSAL_WORDS.cancelled };
    if (error instanceof MeetingMediaError) return { ok: false, reason: "failed", message: error.message };
    deps.log?.warn("meeting screen share not started", { sessionId: id, error: String(error) });
    return { ok: false, reason: "failed", message: REFUSAL_WORDS.failed };
  } finally {
    waiting.delete(entry);
    if (waiting.size === 0) preparing.delete(id);
    if (starting.get(id) === kept) starting.delete(id);
  }
}

async function share(deps: MeetingDeps, input: ShareScreenInput, stop: AbortController): Promise<ShareScreenResult> {
  const { source } = input;
  let session = await readMeetingSession(deps, input.session.orgId, input.session.id);
  const refusal = session ? mediaRefusal(deps.bridge, session, "screen") : "not_live";
  if (!session || refusal) throw new ShareRefusal(refusal ?? "not_live", REFUSAL_WORDS[refusal ?? "not_live"]);
  if (await checkGuardrailPause(deps.db, session.orgId, { agentId: session.agentId, personWaiting: false })) {
    throw new ShareRefusal("paused", REFUSAL_WORDS.paused);
  }
  const scope = await meetingScopeOfSession(deps.db, session.orgId, session.id);
  if (!scope?.sponsorId) throw new ShareRefusal("not_allowed", "Whoever sent the bot is no longer in the workspace.");
  const seenAs: MeetingScope = input.actorUserId ? { ...scope, sponsorId: input.actorUserId } : scope;
  const audio = input.includeAudio !== false && session.mediaCapabilities?.screenAudio === true;
  let prepared: Prepared;
  if (source === "artifact") {
    if (!input.artifactId) throw new ShareRefusal("not_found", "Say which file to show (its Drive id).");
    prepared = await artifactSource(deps, session, seenAs, input.artifactId, audio, stop.signal);
  } else if (source === "dashboard") {
    if (!input.dashboardId) throw new ShareRefusal("not_found", "Say which dashboard to show (its id).");
    prepared = await dashboardSource(deps, session, seenAs, input.dashboardId, stop.signal);
  } else {
    prepared = await computerSource(deps, session, seenAs, source, Boolean(input.actorUserId), stop.signal);
  }

  const shareId = randomUUID();
  let put = false;
  let prevShare: NonNullable<MeetingSessionRow["screenShare"]> | null = null;
  let replacedLocal = false;
  try {
    const label = input.label?.trim()
      ? (await shownText(deps, session, input.label.replace(/\s+/g, " ").trim())).slice(0, 120)
      : prepared.label.slice(0, 120);
    // Re-check owning turn right before replacing/going live so a superseded or cancelled turn never puts up its view.
    if (input.turnId) {
      const [turn] = await deps.db
        .select({ status: meetingTurns.status })
        .from(meetingTurns)
        .where(eq(meetingTurns.id, input.turnId));
      if (turn && turn.status !== "running") {
        throw new ShareRefusal("superseded", REFUSAL_WORDS.superseded);
      }
    }
    session = await readMeetingSession(deps, session.orgId, session.id);
    prevShare = session?.screenShare ?? null;
    // Hot-swap in-place when already presenting: stop only the local frame pump so Google Meet/Teams never flickers.
    if (prevShare) {
      const running = pumps.get(session!.id);
      if (running) {
        replacedLocal = true;
        await running.replace();
      }
    }
    session = await readMeetingSession(deps, session!.orgId, session!.id);
    const late = stop.signal.aborted
      ? "cancelled"
      : session
        ? mediaRefusal(deps.bridge, session, "screen")
        : "not_live";
    if (!session || late) throw new ShareRefusal(late ?? "not_live", REFUSAL_WORDS[late ?? "not_live"]);
    if (input.turnId) {
      const [turn] = await deps.db
        .select({ status: meetingTurns.status })
        .from(meetingTurns)
        .where(eq(meetingTurns.id, input.turnId));
      if (turn && turn.status !== "running") {
        throw new ShareRefusal("superseded", REFUSAL_WORDS.superseded);
      }
    }
    const screenShare = {
      shareId,
      source,
      label,
      ...(source === "artifact" ? { artifactId: input.artifactId! } : {}),
      ...(source === "dashboard" ? { dashboardId: input.dashboardId! } : {}),
      startedAt: new Date().toISOString(),
    };
    // Kept first: a stop asked while the worker starts it finds it.
    const [kept] = await deps.db
      .update(meetingSessions)
      .set({ screenShare, updatedAt: new Date() })
      .where(and(eq(meetingSessions.id, session.id), eq(meetingSessions.status, "live")))
      .returning();
    if (!kept) throw new ShareRefusal("not_live", REFUSAL_WORDS.not_live);
    put = true;
    session = kept;
    const start = async (row: MeetingSessionRow, replace: boolean) => {
      const link = mediaLinkOf(deps.bridge, row);
      if (!link) throw new ShareRefusal("unsupported", REFUSAL_WORDS.unsupported);
      await link.media.startScreen(link.workerUrl, row.id, shareId, {
        ...link.auth,
        width: MEETING_MEDIA_DEFAULTS.maxWidth,
        height: MEETING_MEDIA_DEFAULTS.maxHeight,
        fps: MEETING_MEDIA_DEFAULTS.maxFps,
        audio: prepared.audio,
        ...(replace ? { replace: true } : {}),
        label,
      });
      return link;
    };
    let link: MeetingMediaLink;
    try {
      link = await start(session, Boolean(prevShare));
    } catch (error) {
      if (prevShare) {
        // Worker couldn't hot-swap (e.g. older worker or dropped stream): cleanly tear down prevShare and start fresh.
        const prevLink = mediaLinkOf(deps.bridge, session);
        if (prevLink) {
          await prevLink.media
            .stopScreen(prevLink.workerUrl, session.id, prevShare.shareId, prevLink.auth)
            .catch(() => {});
        }
      }
      const renewed = isStale(error) ? await renewedSession(deps, session) : null;
      if (renewed) session = renewed;
      else if (!prevShare) throw error;
      link = await start(session, false);
    }
    if (prevShare && !replacedLocal) {
      await recordAudit(deps.db, {
        orgId: session.orgId,
        actor: { type: "agent", id: session.agentId },
        action: "meeting.screen_share_stopped",
        target: { type: "meeting_session", id: session.id },
        details: { shareId: prevShare.shareId, reason: "replaced", source: prevShare.source },
        channelId: session.channelId,
      }).catch(() => {});
    }
    await recordAudit(deps.db, {
      orgId: session.orgId,
      ...(input.actorUserId
        ? actingFor(input.actorUserId)
        : { actor: { type: "agent" as const, id: session.agentId } }),
      action: "meeting.screen_share_started",
      target: { type: "meeting_session", id: session.id },
      details: {
        shareId,
        source,
        ...(source === "artifact" ? { artifactId: input.artifactId } : {}),
        ...(source === "dashboard" ? { dashboardId: input.dashboardId } : {}),
        // A live screen is pictures: no rule about words reads it.
        dlpChecked: source === "artifact" || source === "dashboard",
      },
      channelId: session.channelId,
    });
    startPump(deps, session, link, shareId, prepared, stop);
    // Screen-speech synchronization fence: when switching to a new view (or sharing for a newer turn), immediately stop
    // any lingering speech belonging to an older turn/screen so Doug never narrates a replaced visual.
    if (prevShare || input.turnId) {
      await cancelStaleSpeechForTurn(deps, session, input.turnId ?? null).catch(() => {});
    }
    await refreshMeetingLive(deps, session.id);
    return { ok: true, shareId, label };
  } catch (error) {
    const cancelled = stop.signal.aborted;
    stop.abort();
    await prepared.close?.().catch(() => {});
    if (put && session) await endShare(deps, session, shareId, "failed");
    else if (replacedLocal && prevShare && session) {
      // Previous local pump was stopped for hot-swap, then the replacement failed: tear down prevShare on the worker now.
      await endShare(deps, session, prevShare.shareId, "failed").catch(() => {});
    }
    if (!cancelled) {
      if (error instanceof ShareRefusal || error instanceof MeetingMediaError) throw error;
      deps.log?.warn("meeting screen share failed", {
        sessionId: session?.id ?? input.session.id,
        error: String(error),
      });
      throw new ShareRefusal("failed", REFUSAL_WORDS.failed);
    }
    throw error;
  }
}

/** Takes down what is being presented, whichever server put it up. False: nothing was. */
export async function stopMeetingScreenShare(
  deps: MeetingStopDeps,
  asked: MeetingSessionRow,
  reason = "asked",
): Promise<boolean> {
  abortSessionScreenPreparations(asked.id);
  return takeDown(deps, asked, reason);
}

async function takeDown(deps: MeetingStopDeps, asked: MeetingSessionRow, reason: string): Promise<boolean> {
  const session = (await readMeetingSession(deps, asked.orgId, asked.id)) ?? asked;
  const shareId = session.screenShare?.shareId;
  const ended = shareId ? await endShare(deps, session, shareId, reason) : false;
  const pump = pumps.get(session.id);
  if (pump) {
    pump.stop.abort();
    await pump.done;
  }
  return ended;
}

/**
 * The worker's own word that a share ended (someone else presents now, the tab was lost). True when it was the one
 * being presented; an older one's is nothing.
 */
export async function screenShareGone(
  deps: MeetingStopDeps,
  session: MeetingSessionRow,
  shareId: string,
  reason: string,
): Promise<boolean> {
  const pump = pumps.get(session.id);
  const ended = await endShare(deps, session, shareId, reason, true);
  if (pump?.shareId === shareId) {
    pump.stop.abort();
    await pump.done;
  }
  return ended;
}
