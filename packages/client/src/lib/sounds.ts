/**
 * The app's sounds (ADR 0070): which one an event plays. The shared code only names the sound; each app plays
 * its file (web: Web Audio; phone: a bundled asset, both from `@dougbot/ui/sfx`), after the person's choice on
 * that device (off, or a style).
 */
import type { AppNotification, NotificationEvent, NotificationKind } from "../api/types";

/** Same names as `SOUNDS` in `@dougbot/ui/sfx`. */
export type SoundName = "reply" | "done" | "attention" | "approved" | "error" | "stop" | "mention";

let player: ((name: SoundName) => void) | null = null;

/** Each app sets its player once; none (tests, a platform without sound) is silence. */
export function setSoundPlayer(next: ((name: SoundName) => void) | null) {
  player = next;
}

export function playSound(name: SoundName) {
  try {
    player?.(name);
  } catch {
    // A sound never breaks what played it.
  }
}

/**
 * Only what matters has a sound: something waits on you, someone called you, work ended or went wrong. The
 * conversation itself is silent (`dm`, `thread_reply`, `agent_reply`), and so is sending a message.
 */
const BY_KIND: Partial<Record<NotificationKind, SoundName>> = {
  approval: "attention",
  agent_question: "attention",
  browser_handoff: "attention",
  secret_request: "attention",
  join_request: "attention",
  change_request: "attention",
  proposal_waiting: "attention",
  usage_limit: "attention",
  usage_cap: "attention",
  browser_profile_request: "attention",
  skill_update: "done",
  invitation_accepted: "done",
  approval_cover: "done",
  right_hand_decided: "done",
  right_hand_paused: "attention",
  app_created: "done",
  mention: "mention",
  whatsapp_message: "mention",
  mission_finished: "done",
  routine_finished: "done",
  routine_alert: "attention",
  mission_stopped: "error",
  routine_failed: "error",
  run_failed: "error",
  routine_paused: "error",
  // Boards (ADR 0135): an alert and a request to publish wait on you; a widget that stopped is a failure.
  widget_alert: "attention",
  dashboard_proposal: "attention",
  widget_failed: "error",
};

/**
 * The sound for a notification that just arrived (`notification.upserted`): new and unread, once per group (a
 * merge into one already there plays nothing), or none. A WhatsApp conversation rings again as it goes on: its event
 * says when (`alert`), never more than once a minute.
 */
export function soundForNotification(
  n: Pick<AppNotification, "kind" | "waiting" | "count" | "readAt" | "doneAt">,
): SoundName | null {
  if (n.readAt || n.doneAt || (n.count > 1 && n.kind !== "whatsapp_message")) return null;
  return BY_KIND[n.kind] ?? (n.waiting ? "attention" : null);
}

/**
 * The sound for a `notification.upserted` event: none for what is not news (`alert: false`: the person's own undo,
 * or a kind they turned off), so undoing a big clear stays silent.
 */
export function soundForEvent(event: Extract<NotificationEvent, { type: "notification.upserted" }>): SoundName | null {
  return event.alert === false ? null : soundForNotification(event.notification);
}
