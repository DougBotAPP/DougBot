import { createHash } from "node:crypto";
import { and, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import type { BrainSession } from "../brains/types";
import { memoizedRunRead } from "../cache";
import {
  DEFAULT_KNOWLEDGE,
  defaultKnowledgeBySlug,
  defaultKnowledgeCliSkills,
  defaultKnowledgeTurnHint,
  matchingDefaultKnowledge,
  standingWordsOf,
} from "../default-knowledge";
import { extractSkillMentions, requestedSkillsBlock, resolveRequestedSkills } from "../skill-mentions";
import { type AgentCliSession, bindingOfSession, countTurn } from "./bindings";
import { DELIVERY_RULE, essentialMemory, jobSkills, leanSystem, SKILLS_MAX_PER_AGENT } from "./lean";
import { queueReviewIfDue } from "./review";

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
  ...(delivered.readAnswer ? { readAnswer: true } : {}),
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
  /** What the turn sends, in characters (sizes only): kept on the run's `context` step (`cli-session/weight.ts`). */
  weight?: CliTurnWeight;
}

export interface CliTurnWeight {
  /** The system text sent: its whole and each section, by heading. */
  systemChars: number;
  sections: Record<string, number>;
  /** Sections the lean cut left out (`leanSystem`), by heading. */
  dropped: string[];
  /** The session's own text (a resumed session's, not today's) was sent again: the provider's prefix holds. */
  resumed: boolean;
  updateChars: number;
  thisTurnChars: number;
}

type TurnText = {
  system: string;
  thisTurn?: string;
  thisTurnFound?: string;
  thisTurnRecall?: string;
  session?: BrainSession;
  orgId: string;
  agentId: string;
  channelId: string;
  /** The message the turn answers: what built-in knowledge it calls for. */
  trigger?: string;
  /** The turn's tools: built-in knowledge only where `load_skill` is one. */
  tools?: readonly { name: string }[];
  /** Keep `# Available skills` in the system prompt (when the CLI does not consume `turn.skills` as a native plugin dir). */
  keepSkillsList?: boolean;
};

async function enabledSkillCount(db: Executor, orgId: string, agentId: string): Promise<number> {
  const { agentSkills, skills } = schema;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(agentSkills)
    .innerJoin(skills, eq(skills.id, agentSkills.skillId))
    .where(
      and(
        eq(agentSkills.orgId, orgId),
        eq(agentSkills.agentId, agentId),
        eq(agentSkills.enabled, true),
        isNull(skills.deletedAt),
      ),
    );
  return row?.n ?? 0;
}

/**
 * The turn of a session bound to its conversation (`agent_cli_sessions`), with its system text kept and the changes
 * at the top of "# This turn"; any other turn as it is. The binding keeps what the session now knows.
 */
export async function cliSessionTurn<T extends TurnText>(
  db: Executor,
  on: boolean,
  turn: T,
  options?: {
    keepSkillsList?: boolean;
    readAnswer?: boolean;
    /** The turn is for someone the agent's workings were kept from (docs/adr/doug-0201-agents-answer-the-whole-team.md §3). */
    withheldFrom?: { personId: string | null };
  },
): Promise<CliSessionTurn<T>> {
  const none: CliSessionTurn<T> = { turn, bound: false, ended: async () => {}, failed: async () => {} };
  const session = turn.session;
  if (!on || !session?.id) return none;
  const binding = await memoizedRunRead(`cliBinding:${turn.orgId}:${turn.agentId}:${session.id}`, () =>
    bindingOfSession(db, turn.orgId, turn.agentId, session.id),
  );
  if (!binding) return none;
  // Lean (§12): the agent's instructions and essential memory first, the product's mechanics as room allows.
  const [memory, dbSkills] = await Promise.all([
    options?.withheldFrom
      ? null
      : essentialMemory(db, { orgId: turn.orgId, agentId: turn.agentId, channelId: turn.channelId }),
    jobSkills(db, turn.orgId, turn.agentId, options?.withheldFrom),
  ]);
  const canLoadSkill = turn.tools?.some((t) => t.name === "load_skill") === true;
  const dbSlugs = new Set(dbSkills.map((s) => s.slug.toLowerCase()));
  const standing = standingWordsOf(turn.system);
  const explicitSlugs = new Set(extractSkillMentions(turn.trigger ?? ""));
  // Default knowledge is already available through load_skill. Don't ship native plugin folders just to answer
  // a fact. Keep installed skills, explicit mentions and conversations which have started work on the full path.
  const readAnswer =
    options?.readAnswer === true &&
    dbSkills.length === 0 &&
    explicitSlugs.size === 0 &&
    (!session.resume || binding.delivered?.readAnswer === true);
  const explicitCliKnowledge = canLoadSkill
    ? DEFAULT_KNOWLEDGE.filter((k) => explicitSlugs.has(k.slug) && !dbSlugs.has(k.slug)).map((k) => ({
        slug: k.slug,
        description: k.description,
        body: k.body,
      }))
    : [];
  const autoCliKnowledge =
    canLoadSkill && !readAnswer
      ? defaultKnowledgeCliSkills(dbSlugs, [standing, turn.trigger].filter(Boolean).join("\n"))
      : [];
  const autoSlugs = new Set(autoCliKnowledge.map((k) => k.slug));
  const builtInSkills = [...autoCliKnowledge, ...explicitCliKnowledge.filter((k) => !autoSlugs.has(k.slug))];
  const dbCap = Math.max(0, SKILLS_MAX_PER_AGENT - builtInSkills.length);
  const keptDbSkills =
    dbSkills.length <= dbCap
      ? dbSkills
      : (() => {
          // Reserve plugin slots for built-in knowledge (such as video-frame-craft) and workspace overrides inside
          // the runner's `SKILLS_MAX` cap so 98+ workspace skills never evict built-in skills past index 99.
          const overrideSet = new Set(dbSkills.filter((s) => defaultKnowledgeBySlug(s.slug) !== null));
          const remainingSlots = Math.max(0, dbCap - overrideSet.size);
          let takenRegular = 0;
          const out: typeof dbSkills = [];
          for (const s of dbSkills) {
            if (overrideSet.has(s)) {
              out.push(s);
            } else if (takenRegular < remainingSlots) {
              out.push(s);
              takenRegular++;
            }
          }
          return out.slice(0, dbCap);
        })();
  const skills = canLoadSkill ? [...keptDbSkills, ...builtInSkills].slice(0, SKILLS_MAX_PER_AGENT) : dbSkills;

  const requestedKeepSkills = options?.keepSkillsList === true || turn.keepSkillsList === true;
  const skillsOverflow =
    !requestedKeepSkills &&
    (dbSkills.length > dbCap ||
      (dbSkills.length >= SKILLS_MAX_PER_AGENT && (await enabledSkillCount(db, turn.orgId, turn.agentId)) > dbCap));
  const keepSkillsList = requestedKeepSkills || skillsOverflow;
  const lean = leanSystem(
    [turn.system, memory, readAnswer ? "" : DELIVERY_RULE].filter(Boolean).join("\n\n"),
    undefined,
    {
      keepSkillsList,
    },
  );
  const plan = planTurnContext(binding.delivered, lean.text, session.resume);
  if (readAnswer) plan.delivered.readAnswer = true;
  const keep = (delivered: CliSessionDelivered | null) =>
    db
      .update(schema.agentCliSessions)
      .set({ delivered })
      .where(and(eq(schema.agentCliSessions.id, binding.id), eq(schema.agentCliSessions.orgId, binding.orgId)));
  // Persist `delivered` concurrently with the CLI launch; `ended()` and `failed()` wait for it so rollback/count never race.
  const kept = keep(plan.delivered).catch(() => {});
  // "# This turn" keeps the time, the place and why it was called: what a search on the trigger found is left to the
  // agent's own search_context (its essentials are in its system text).
  const found = turn.thisTurnFound?.trim() ?? "";
  const now = turn.thisTurn?.trim() ?? "";
  const head = found && now.endsWith(found) ? now.slice(0, -found.length).trim() : now;
  // Built-in knowledge (docs/adr/doug-0162-default-agent-knowledge.md): a skill folder for Claude Code, and for the
  // other CLIs a line in this turn when its words call for one. A workspace skill of the same slug takes its place.
  const matchedKnowledge = canLoadSkill
    ? matchingDefaultKnowledge([turn.trigger, head].filter(Boolean).join("\n"), standing).filter(
        (k) => !dbSlugs.has(k.slug),
      )
    : [];
  const requestedBlock = canLoadSkill
    ? requestedSkillsBlock(resolveRequestedSkills(turn.trigger ?? "", dbSkills, DEFAULT_KNOWLEDGE))
    : "";
  const recall = found && now.endsWith(found) ? turn.thisTurnRecall : undefined;
  const knowledge = defaultKnowledgeTurnHint(
    matchedKnowledge,
    readAnswer && !session.resume ? turn.trigger : undefined,
  );
  const thisTurn = [plan.update, head, requestedBlock, knowledge, recall].filter(Boolean).join("\n\n");
  const { thisTurnFound: _found, thisTurnRecall: _recall, keepSkillsList: _keepSkills, ...rest } = turn;
  const weight: CliTurnWeight = {
    systemChars: plan.system.length,
    sections: Object.fromEntries([...contextSections(plan.system)].map(([h, text]) => [h, text.length])),
    dropped: lean.dropped,
    resumed: plan.system !== lean.text,
    updateChars: plan.update.length,
    thisTurnChars: thisTurn.length,
  };
  return {
    turn: {
      ...(rest as T),
      system: plan.system,
      cliSession: true,
      skills,
      thisTurn,
      ...(readAnswer ? { readAnswer: true } : {}),
    },
    bound: true,
    weight,
    ended: async () => {
      await kept;
      const counted = await countTurn(db, binding.id, binding.orgId);
      if (counted) await queueReviewIfDue(db, counted, false);
    },
    failed: async () => {
      await kept;
      // If the session's first turn (!session.resume or 0 turns completed) failed before completing, reset delivered
      // to null so the next retry re-sends the full system context and replacement handoff
      // (docs/adr/doug-0092-history-recall-and-session-handoff.md).
      if (!session.resume || binding.turns === 0 || !binding.delivered) {
        await keep(null);
        return;
      }
      if (plan.update) await keep(resendContext(plan.delivered));
    },
  };
}
