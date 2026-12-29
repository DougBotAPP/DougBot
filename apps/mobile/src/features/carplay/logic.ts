import { speakingNow } from "../call/voice-look";

/**
 * The app in the car (docs/adr/doug-0130-carplay-voice.md). Pure rules, so they are tested without a car. Apple's rules
 * for a voice-based conversational app are in the ADR: it opens on the voice, shows only who and the state (never what
 * was said), and holds the microphone only while the voice screen is up.
 */

/** The voice screen's states. Apple's template takes five at most. */
export const CAR_STATES = ["connecting", "listening", "thinking", "speaking", "muted"] as const;
export type CarState = (typeof CAR_STATES)[number];

/** What is in the way of talking, each with its own words on the car's screen. */
export const CAR_NOTICES = [
  "signedOut",
  "noMic",
  "voiceOff",
  "noCredits",
  "offline",
  "noAgent",
  "busy",
  "failed",
  "paused",
  "ended",
] as const;
export type CarNotice = (typeof CAR_NOTICES)[number];

/** Nothing said for this long: the conversation ends and the microphone with it. Longer while the agent works. */
export const CAR_IDLE_MS = 60_000;
export const CAR_WORKING_IDLE_MS = 3 * 60_000;
/** The template ignores states that change too fast: the last one wins, at most this often. */
export const CAR_STATE_EVERY_MS = 900;
/** A phone call or Siri over us: past this, the conversation ends instead of waiting. */
export const CAR_INTERRUPTED_MS = 30_000;
/** How often requests for approval are looked for while the agent works. */
export const CAR_APPROVALS_EVERY_MS = 5_000;
/** And for this long after it stops: work that stops at an approval stops being work as the request is made. */
export const CAR_APPROVALS_AFTER_MS = 20_000;
/** How often the microphone's permission is read again while the car says there is none. */
export const CAR_MIC_EVERY_MS = 2_000;
/** No answer while getting ready: said, with a way to try again. */
export const CAR_GIVE_UP_MS = 15_000;
/** Some cars show no more rows than this. */
export const CAR_AGENTS_MAX = 12;

/** The state the voice screen shows. */
export function carState(call: {
  phase: string;
  micOn: boolean;
  working: boolean;
  caption: { who: "agent" | "me" } | null;
  level: number;
}): CarState {
  if (call.phase === "connecting") return "connecting";
  // Before what the Doug is doing: the mute button is drawn on this state alone, and a screen that says the microphone
  // is on while it is off has the next press turn it back on.
  if (!call.micOn) return "muted";
  if (speakingNow(call.caption?.who ?? null, call.level)) return "speaking";
  if (call.working) return "thinking";
  return "listening";
}

/** What went wrong, from the server's answer or the lack of one. */
export function carNotice(error: unknown): CarNotice {
  const e = error as { status?: unknown; code?: unknown; name?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (e?.status === 401) return "signedOut";
  if (code === "live_voice.no_credits" || code === "live_voice.month_limit") return "noCredits";
  if (
    code === "live_voice.off" ||
    code === "live_voice.update_app" ||
    code === "live_voice.no_house" ||
    code === "live_voice.key_invalid" ||
    code === "live_voice.no_access"
  )
    return "voiceOff";
  if (code === "live_voice.no_agent" || e?.status === 404 || e?.status === 403) return "noAgent";
  if (e?.name === "NetworkError" || error instanceof TypeError || e?.name === "CarTimeout") return "offline";
  return "failed";
}

/** Why a conversation that ended on its own did; null: the person ended it. */
export function carEnded(closedBy: string | null): CarNotice {
  if (closedBy === "connection_lost") return "offline";
  return "ended";
}

/**
 * Notices with a button that tries again. The others need something done on the phone some other time: the notice says
 * the condition and never asks for it. The microphone's permission can be given on the phone while the car waits (and
 * is read again on its own), so it gets the button.
 */
export const carRetries = (notice: CarNotice) =>
  notice !== "signedOut" && notice !== "voiceOff" && notice !== "noCredits";

/** The agents to choose from in the car: who is talked to first, then who answers by default, then the rest. */
export function carAgents<A extends { id: string }>(agents: readonly A[], currentId: string | null, max: number): A[] {
  const limit = Math.max(1, Math.min(CAR_AGENTS_MAX, max));
  if (agents.length === 0) return [];
  let current: A | undefined;
  if (currentId !== null) {
    for (const a of agents) {
      if (a.id === currentId) {
        current = a;
        break;
      }
    }
  }
  const out: A[] = [];
  if (current) out.push(current);
  for (const a of agents) {
    if (out.length >= limit) break;
    if (current && a.id === currentId) continue;
    out.push(a);
  }
  return out;
}

/** Whether nobody has said anything for too long. */
export const carIdle = (lastVoiceAt: number, working: boolean, now: number) =>
  now - lastVoiceAt > (working ? CAR_WORKING_IDLE_MS : CAR_IDLE_MS);

/** The requests for approval that came since the conversation started, not told yet. */
export function newApprovals<A extends { id: string; agentId: string; status: string }>(
  list: readonly A[],
  agentId: string,
  known: ReadonlySet<string>,
): A[] {
  return list.filter((a) => a.agentId === agentId && a.status === "pending" && !known.has(a.id));
}

/** What the voice is told when the conversation starts: the person is driving. */
export const CAR_RULES = [
  "The person is driving and hears you through the car. Keep every turn to one or two short sentences.",
  "Never ask them to look at, unlock, pick up or touch the phone or the car's screen, and never say that you can control the car, the radio or the phone: you can't.",
  "Do what they ask as usual. If something needs an approval, a sign-in or a secret, say once that it is waiting in the app for later, and go on. Never ask for that approval by voice and never take a spoken yes as one.",
].join(" ");

/** Said when the agent's work stops at an approval. */
export const CAR_APPROVAL_LINE =
  "What you were doing now waits for the person's approval, kept in the app. Tell them so in one short sentence, for later. Don't ask them to approve it and don't tell them to take the phone.";
