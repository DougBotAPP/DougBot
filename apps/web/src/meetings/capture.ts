import type { ApiClient, MeetingCaptureInput } from "@dougbot/client";
import { ApiError } from "@dougbot/client";
import { desktopPlatform, inDesktopApp } from "@/lib/desktop";
import { CAPTURE_WORKLET } from "@/live-voice/leg-house";
import { type Piece, PieceCutter, RATE, wavBase64 } from "./capture-cut";

/**
 * A meeting recorded by this browser (docs/adr/doug-0126-meeting-bot.md, "Recording from the person's browser"): the
 * sound of the meeting's tab and of the microphone, apart, sent in pieces. Nothing joins the room. It belongs to the
 * page, not to a screen: it goes on while the person moves around the app.
 */

export type CaptureNote = "saved" | "over" | "lost";

export interface CaptureState {
  orgId: string;
  sessionId: string;
  startedAt: number;
  phase: "recording" | "saving";
  /** Whether the microphone goes into the recording; null when the browser gave none. */
  mic: boolean | null;
  /** The server doesn't answer: the pieces wait here. */
  waiting: boolean;
}

/** Why a recording didn't start. */
export class CaptureRefusal extends Error {
  constructor(readonly why: "canceled" | "no_audio" | "unsupported") {
    super(why);
    this.name = "CaptureRefusal";
  }
}

/**
 * Only Chromium gives a page the sound of another tab, and the Mac and Linux apps have no way to it: there the browser
 * is where to record.
 */
export function canCapture(): boolean {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getDisplayMedia) return false;
  if (!("CaptureController" in window)) return false;
  return !inDesktopApp() || desktopPlatform() === "windows";
}

const BEAT_MS = 30_000;
const RETRY_MS = [2_000, 4_000, 8_000, 15_000];
/** Answers that mean "try again", with the piece kept: the server restarting, a busy one, no network. */
const passes = (error: unknown) =>
  !(error instanceof ApiError) || error.status >= 500 || error.status === 429 || error.status === 408;

let state: CaptureState | null = null;
let stopNow: (() => Promise<void>) | null = null;
let setMicNow: ((on: boolean) => void) | null = null;
const listeners = new Set<() => void>();
const endings = new Set<(note: CaptureNote) => void>();

function set(next: CaptureState | null) {
  state = next;
  for (const listener of listeners) listener();
}

export const captureNow = () => state;
export function onCapture(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
/** Told once when a recording is over, with how it ended. */
export function onCaptureEnd(listener: (note: CaptureNote) => void) {
  endings.add(listener);
  return () => void endings.delete(listener);
}
export const stopCapture = () => stopNow?.() ?? Promise.resolve();
export const setCaptureMic = (on: boolean) => setMicNow?.(on);

const end = (stream: MediaStream | null) => {
  for (const track of stream?.getTracks() ?? []) track.stop();
};

/** The tab to record, picked by the person. Called straight from their click: the browser asks for one. */
async function pickTab(): Promise<MediaStream> {
  if (!canCapture()) throw new CaptureRefusal("unsupported");
  let picked: MediaStream;
  try {
    picked = await navigator.mediaDevices.getDisplayMedia({
      // A picture nobody looks at, as small as it goes: the browser shares no sound without one.
      video: { width: { max: 320 }, frameRate: { max: 1 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      selfBrowserSurface: "exclude",
      systemAudio: "include",
    } as DisplayMediaStreamOptions);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError") throw new CaptureRefusal("canceled");
    throw error;
  }
  if (picked.getAudioTracks().length === 0) {
    end(picked);
    throw new CaptureRefusal("no_audio");
  }
  return picked;
}

type CaptureApi = Pick<NonNullable<ApiClient["meetings"]>, "capture" | "capturePiece" | "leave">;

/** Starts recording. Resolves once the server has the recording and its card is in the conversation. */
export async function startCapture(
  api: CaptureApi,
  input: { orgId: string; title: string; channelId?: string },
): Promise<void> {
  if (state) return;
  const tab = await pickTab();
  const mic = await navigator.mediaDevices
    .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    // Without the microphone the others are still worth writing down: the bar says it is missing.
    .catch(() => null);
  const ctx = new AudioContext();
  try {
    const session = await api.capture!(input.orgId, { title: input.title, channelId: input.channelId });
    const workletUrl = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "application/javascript" }));
    try {
      await ctx.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }
    if (ctx.state === "suspended") await ctx.resume().catch(() => {});
    record(api, { orgId: input.orgId, sessionId: session.id, tab, mic, ctx });
  } catch (error) {
    end(tab);
    end(mic);
    void ctx.close().catch(() => {});
    throw error;
  }
}

function record(
  api: CaptureApi,
  on: { orgId: string; sessionId: string; tab: MediaStream; mic: MediaStream | null; ctx: AudioContext },
) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const queue: MeetingCaptureInput[] = [];
  let seq = 0;
  let over: CaptureNote | null = null;
  let sending: Promise<void> | null = null;
  let wake: (() => void) | null = null;

  const update = (patch: Partial<CaptureState>) => {
    if (state?.sessionId === on.sessionId) set({ ...state, ...patch });
  };

  /** One at a time and in order, each kept until the server has it. */
  const drain = async () => {
    for (let tries = 0; queue.length > 0 && !over; ) {
      try {
        await api.capturePiece!(on.orgId, on.sessionId, queue[0]!);
        queue.shift();
        tries = 0;
        if (state?.waiting) update({ waiting: false });
      } catch (error) {
        if (passes(error)) {
          update({ waiting: true });
          // Stopped and still no answer after a while: what got there is kept, and the person gets their page back.
          if (state?.phase === "saving" && tries >= RETRY_MS.length + 4) {
            over = "lost";
            break;
          }
          await new Promise<void>((done) => {
            wake = done;
            setTimeout(done, RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]);
          });
          tries += 1;
          continue;
        }
        // The server ended it (stopped from its card, the limit): nothing more is taken. Another refusal is this
        // piece's alone.
        if (error instanceof ApiError && (error.code === "meeting.capture_over" || error.status !== 400)) {
          over = "over";
          break;
        }
        queue.shift();
      }
    }
  };
  const send = (next: MeetingCaptureInput) => {
    queue.push(next);
    sending ??= drain().finally(() => {
      sending = null;
      if (over === "over") void stop();
    });
  };

  const cutter = (from: "me" | "meeting") =>
    new PieceCutter((piece: Piece) =>
      send({ elapsedMs: elapsed(), piece: { seq: ++seq, from, startMs: piece.startMs, audio: wavBase64(piece.pcm) } }),
    );
  const listen = (stream: MediaStream, cut: PieceCutter) => {
    const node = new AudioWorkletNode(on.ctx, "dougbot-pcm", {
      processorOptions: { rate: RATE },
      numberOfInputs: 1,
      numberOfOutputs: 0,
    });
    node.port.onmessage = (e) => cut.push(new Int16Array(e.data as ArrayBuffer), elapsed());
    on.ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(node);
  };
  const cuts = [cutter("meeting")];
  listen(on.tab, cuts[0]!);
  if (on.mic) {
    cuts.push(cutter("me"));
    listen(on.mic, cuts[1]!);
  }

  const settling = setInterval(() => {
    for (const cut of cuts) cut.settle(elapsed());
  }, 1_000);
  const beating = setInterval(() => {
    if (queue.length === 0) send({ elapsedMs: elapsed() });
  }, BEAT_MS);
  const leaving = (e: BeforeUnloadEvent) => e.preventDefault();
  window.addEventListener("beforeunload", leaving);

  let stopping: Promise<void> | null = null;
  const stop = () => {
    stopping ??= (async () => {
      clearInterval(settling);
      clearInterval(beating);
      end(on.tab);
      end(on.mic);
      void on.ctx.close().catch(() => {});
      update({ phase: "saving" });
      if (!over) {
        for (const cut of cuts) cut.flush();
        send({ elapsedMs: elapsed() });
        wake?.();
        await sending;
      }
      if (!over) {
        over = await api.leave(on.orgId, on.sessionId).then(
          () => "saved" as const,
          // Its lease runs out by itself, and the minutes come then.
          () => "lost" as const,
        );
      }
      window.removeEventListener("beforeunload", leaving);
      stopNow = null;
      setMicNow = null;
      set(null);
      for (const told of endings) told(over);
    })();
    return stopping;
  };
  // The person pressed the browser's own "stop sharing", or closed the meeting's tab.
  for (const track of on.tab.getTracks()) track.addEventListener("ended", () => void stop());
  stopNow = stop;
  setMicNow = (live) => {
    const tracks = on.mic?.getAudioTracks() ?? [];
    if (tracks.length === 0) return;
    for (const track of tracks) track.enabled = live;
    update({ mic: live });
  };
  set({
    orgId: on.orgId,
    sessionId: on.sessionId,
    startedAt,
    phase: "recording",
    mic: on.mic ? true : null,
    waiting: false,
  });
  // Closed while the server was making the recording: it ends with nothing in it.
  if (on.tab.getAudioTracks().every((track) => track.readyState === "ended")) void stop();
}
