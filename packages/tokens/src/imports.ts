/** Workspace transfer (ADR 0055). The first format is the one written by current clients. */
export const IMPORT_FORMATS = ["dougbot.bundle", "agenteschat.bundle"] as const;
export const IMPORT_NOTE_CHARS = 8000;
export const NOTE_KINDS = ["fact", "preference", "decision", "note", "lesson"] as const;

export const IMPORT_KINDS = ["agent", "skill", "channel", "routine", "note"] as const;
export const IMPORT_SKIP_REASONS = [
  "exists",
  "model_not_in_catalog",
  "invalid_skill",
  "schedule_unsupported",
  "schedule_in_past",
  "secret_like",
  "agent_not_picked",
  "channel_not_picked",
  "invalid",
  "failed",
  "too_many_routines",
] as const;

/** How much one import carries (the route refuses more) and applies per call. */
export const IMPORT_LIMITS = {
  agents: 200,
  skills: 300,
  channels: 300,
  routines: 1000,
  notes: 5000,
  bodyBytes: 32 * 1024 * 1024,
  /** Items one apply may create or update: a big import is applied in chunks of `pick`, in the plan's order. */
  perApply: 200,
};
