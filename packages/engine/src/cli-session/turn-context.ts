import { createHash } from "node:crypto";
import { and, type Executor, eq, schema } from "@dougbot/db";
import type { BrainSession } from "../brains/types";
import { type AgentCliSession, bindingOfSession, countTurn } from "./bindings";
import { cliSkillsFor, queueReviewIfDue } from "./review";

/**
 * A stable system prompt, and what changed sent in the turn (docs/adr/doug-0068-agent-as-cli-session.md §3). A CLI
 * session keeps the system text it started with: every later turn sends that same text, so the provider's cached
 * prefix stays warm, and the sections of the context that changed since (the instructions, the team, the skills, the
 * rules: each `# ` heading of the system text) go at the top of the turn's own input. A section that went away is said
 * once. The session's binding keeps the text it started with and a hash per section as the session knows it now.
 */

export type CliSessionDelivered = NonNullable<AgentCliSession["delivered"]>;

/** The heading of the text before any `# ` line. */
const PREAMBLE = "";

/** The system text cut at its `# ` headings: the heading (its line, without the mark) to the section's whole text. */
export function contextSections(system: string): Map<string, string> {
  const out = new Map<string, string>();
  let heading = PREAMBLE;
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join("\n").trim();
    if (!text) return;
    // Two sections under one heading are one: neither replaces the other when it changes.
    const before = out.get(heading);
    out.set(heading, before ? `${before}\n\n${text}` : text);
  };
  for (const line of system.split("\n")) {
    const head = /^# (.+)$/.exec(line);
    if (head) {
      flush();
      heading = head[1]?.trim() ?? PREAMBLE;
      lines = [line];
    } else lines.push(line);
  }
  flush();
  return out;
}

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Each section's hash, as the binding keeps them. */
export function sectionHashes(system: string): Record<string, string> {
  return Object.fromEntries([...contextSections(system)].map(([heading, text]) => [heading, hashOf(text)]));
}

/** The opening of the turn's block of changes. */
export const CONTEXT_UPDATE_HEAD =
  "# Context update\nYour context changed since this session started. What follows replaces what your system prompt says under the same heading; it holds from now on.";

export interface TurnContextPlan {
  /** The system text to send: the session's own, unchanged. */
  system: string;
  /** The block for the top of the turn's input, or "" when nothing changed. */
  update: string;
  /** What the binding keeps after this turn. */
  delivered: CliSessionDelivered;
}

/**
 * What a turn sends. A new session (nothing delivered, or not resumed) starts with today's text whole; a resumed one
 * keeps its text and gets the sections whose hash changed, and a line for those gone.
 */
export function planTurnContext(
  delivered: CliSessionDelivered | null | undefined,
  current: string,
  resume: boolean,
): TurnContextPlan {
  if (!delivered || !resume) {
    return { system: current, update: "", delivered: { system: current, sections: sectionHashes(current) } };
  }
  const now = contextSections(current);
  const changed: string[] = [];
  const hashes: Record<string, string> = {};
  for (const [heading, text] of now) {
    const hash = hashOf(text);
    hashes[heading] = hash;
    if (delivered.sections[heading] !== hash) changed.push(text);
  }
  const gone = Object.keys(delivered.sections).filter((heading) => heading !== PREAMBLE && !now.has(heading));
  const parts = [
    ...changed,
    ...(gone.length > 0 ? [`# No longer applies\n${gone.map((h) => `- "${h}"`).join("\n")}`] : []),
  ];
  return {
    system: delivered.system,
    update: parts.length > 0 ? `${CONTEXT_UPDATE_HEAD}\n\n${parts.join("\n\n")}` : "",
    delivered: { system: delivered.system, sections: hashes },
  };
}

/** A turn that failed before the session read it: its changes are sent again next turn. */
export const resendContext = (delivered: CliSessionDelivered): CliSessionDelivered => ({
  system: delivered.system,
  sections: sectionHashes(delivered.system),
});

/** A computer brain's turn as the CLI session sends it, with how to close it. */
export interface CliSessionTurn<T> {
  turn: T;
  /** A session bound to its conversation: its turns are logged (`recordedBrain`, §9). */
  bound: boolean;
  /** The turn ran: one more turn on the binding. */
  ended(): Promise<void>;
  /** The turn failed: what it was to say is said again next turn. */
  failed(): Promise<void>;
}

type TurnText = { system: string; thisTurn?: string; session?: BrainSession; orgId: string; agentId: string };

/**
 * The turn of a session bound to its conversation (`agent_cli_sessions`), with its system text kept and the changes
 * at the top of "# This turn"; any other turn as it is. The binding keeps what the session now knows.
 */
export async function cliSessionTurn<T extends TurnText>(
  db: Executor,
  on: boolean,
  turn: T,
): Promise<CliSessionTurn<T>> {
  const none: CliSessionTurn<T> = { turn, bound: false, ended: async () => {}, failed: async () => {} };
  const session = turn.session;
  if (!on || !session?.id) return none;
  const binding = await bindingOfSession(db, turn.orgId, turn.agentId, session.id);
  if (!binding) return none;
  const plan = planTurnContext(binding.delivered, turn.system, session.resume);
  const keep = (delivered: CliSessionDelivered) =>
    db
      .update(schema.agentCliSessions)
      .set({ delivered })
      .where(and(eq(schema.agentCliSessions.id, binding.id), eq(schema.agentCliSessions.orgId, binding.orgId)));
  await keep(plan.delivered);
  const thisTurn = [plan.update, turn.thisTurn].filter(Boolean).join("\n\n");
  const skills = await cliSkillsFor(db, turn.orgId, turn.agentId);
  return {
    turn: { ...turn, system: plan.system, cliSession: true, skills, ...(thisTurn ? { thisTurn } : {}) },
    bound: true,
    ended: async () => {
      const counted = await countTurn(db, binding.id, binding.orgId);
      if (counted) await queueReviewIfDue(db, counted, false);
    },
    failed: async () => {
      if (plan.update) await keep(resendContext(plan.delivered));
    },
  };
}
