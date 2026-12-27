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
import { type AgentCliSession, bindingOfSession, countTurn, keepDelivered } from "./bindings";
import {
  currentMemoryLines,
  type HeldMemory,
  heldIn,
  holding,
  type MemoryLine,
  memoryHash,
  memoryNews,
  savedHere,
} from "./held-memory";
import {
  DELIVERY_RULE,
  ESSENTIAL_HEADING,
  essentialMemory,
  jobSkills,
  leanSystem,
  opensConversation,
  SKILLS_MAX_PER_AGENT,
} from "./lean";
import { queueReviewIfDue } from "./review";
import { type StandingText, unsaid } from "./said";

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

/** The text cut in two: what every session of the agent reads, and what is this person's or conversation's own. */
function splitOpening(text: string, apart: (heading: string) => boolean): { system: string; opening: string } {
  const sections = [...contextSections(text)];
  const own = sections.filter(([heading]) => heading !== PREAMBLE && apart(heading));
  if (own.length === 0) return { system: text, opening: "" };
  const rest = sections.filter(([heading]) => heading === PREAMBLE || !apart(heading));
  return { system: rest.map(([, t]) => t).join("\n\n"), opening: own.map(([, t]) => t).join("\n\n") };
}

const wholeOf = (d: Pick<CliSessionDelivered, "system" | "opening">) =>
  [d.system, d.opening].filter(Boolean).join("\n\n");

/** Each section's hash, as the binding keeps them. */
export function sectionHashes(system: string): Record<string, string> {
  return Object.fromEntries([...contextSections(system)].map(([heading, text]) => [heading, hashOf(text)]));
}

/** The opening of the turn's block of changes. */
export const CONTEXT_UPDATE_HEAD =
  "# Context update\nYour context changed since this session started. What follows replaces what your system prompt says under the same heading; it holds from now on.";

/** Brains whose runner reports a compaction (`brain.compaction`): the others may fold their history unseen. */
const SAYS_COMPACTION: ReadonlySet<string> = new Set(["claude_code", "codex"]);

/** A section shorter than this is written again rather than pointed at. */
const AGAIN_MIN_CHARS = 200;

export interface TurnContextPlan {
  /** The system text to send: the session's own, unchanged. */
  system: string;
  /** What the session reads once at the start of the conversation (`CliSessionDelivered.opening`), or "". */
  opening: string;
  /** The block for the top of the turn's input, or "" when nothing changed. */
  update: string;
  /** What the binding keeps after this turn. */
  delivered: CliSessionDelivered;
}

/**
 * What a turn sends. A new session (nothing delivered, or not resumed) starts with today's text whole; a resumed one
 * keeps its text and gets the sections whose hash changed, and a line for those gone. A section back to a version the
 * session already holds (a short question, then work; a notice with no person behind it, then the person) is pointed
 * at, never written again: what a turn adds stays in the conversation and every later call reads it.
 */
export function planTurnContext(
  delivered: CliSessionDelivered | null | undefined,
  current: string,
  resume: boolean,
  /** The brain says when it compacts, so an earlier update is known to be still in its conversation. */
  updatesStay = true,
  /** Sections a new session reads at the start of its conversation instead of in its system text. */
  apart: (heading: string) => boolean = () => false,
  /** Sections the session is told apart, whatever their hash: what it hears in the section's place ("": nothing). */
  instead: ReadonlyMap<string, string> = new Map(),
): TurnContextPlan {
  if (!delivered || !resume) {
    const { system, opening } = splitOpening(current, apart);
    return {
      system,
      opening,
      update: "",
      delivered: { system, ...(opening ? { opening } : {}), sections: sectionHashes(current) },
    };
  }
  const now = contextSections(current);
  let own: Record<string, string> | undefined;
  let opened: Record<string, string> | undefined;
  const before = delivered.updates ?? { count: 0, sections: {} };
  const count = before.count + 1;
  const given: Record<string, Record<string, number>> = { ...before.sections };
  const changed: string[] = [];
  const again = new Map<string, string[]>();
  const hashes: Record<string, string> = {};
  for (const [heading, text] of now) {
    const hash = hashOf(text);
    hashes[heading] = hash;
    const news = instead.get(heading);
    if (news !== undefined) {
      if (news) changed.push(news);
      continue;
    }
    if (delivered.sections[heading] === hash) continue;
    // The preamble has no heading to point at, and a short section costs no more than the pointer.
    if (heading !== PREAMBLE && text.length > AGAIN_MIN_CHARS) {
      own ??= sectionHashes(delivered.system);
      const update = updatesStay ? given[heading]?.[hash] : undefined;
      let place: string | null = null;
      if (own[heading] === hash) {
        place = "your system prompt";
      } else if (updatesStay && delivered.opening) {
        opened ??= sectionHashes(delivered.opening);
        if (opened[heading] === hash) place = "the start of this conversation";
      }
      if (!place && update) place = `context update ${update}`;
      if (place) {
        again.set(place, [...(again.get(place) ?? []), heading]);
        continue;
      }
    }
    changed.push(text);
    given[heading] = { ...given[heading], [hash]: count };
  }
  const gone = Object.keys(delivered.sections).filter((heading) => heading !== PREAMBLE && !now.has(heading));
  const quoted = (headings: string[]) => headings.map((h) => `"${h}"`).join(", ");
  const parts = [
    ...(again.size > 0
      ? [
          `# Applies again\nFollow these exactly as written there; they replace any other version you were given:\n${[
            ...again,
          ]
            .map(([place, headings]) => `- In ${place}: ${quoted(headings)}`)
            .join("\n")}`,
        ]
      : []),
    ...changed,
    ...(gone.length > 0 ? [`# No longer applies\n${gone.map((h) => `- "${h}"`).join("\n")}`] : []),
  ];
  const said = parts.length > 0;
  return {
    system: delivered.system,
    opening: delivered.opening ?? "",
    update: said ? `${CONTEXT_UPDATE_HEAD}\nThis is context update ${count}.\n\n${parts.join("\n\n")}` : "",
    delivered: {
      system: delivered.system,
      ...(delivered.opening ? { opening: delivered.opening } : {}),
      sections: hashes,
      ...(said ? { updates: { count, sections: given } } : delivered.updates ? { updates: delivered.updates } : {}),
    },
  };
}

/**
 * What the session still knows for sure: its system text and what opened the conversation, which a brain that says it
 * compacted reads again. After a turn that failed before the session read it, or a
 * compaction that folded the earlier updates into a summary, the changes are sent whole again next turn. What it held of
 * the memory goes too: the opening may list one it was told is no longer true, so a memory that changed is read whole.
 */
export const resendContext = (delivered: CliSessionDelivered): CliSessionDelivered => ({
  system: delivered.system,
  ...(delivered.opening ? { opening: delivered.opening } : {}),
  sections: sectionHashes(wholeOf(delivered)),
  ...(delivered.readAnswer ? { readAnswer: true } : {}),
  ...(delivered.shortText ? { shortText: true } : {}),
  ...(delivered.references ? { references: delivered.references } : {}),
});

/** A function: `lean.ts` and this file load each other. */
const essentialSection = () => ESSENTIAL_HEADING.slice(2);

/**
 * What the session holds of the agent's memory after this turn, and what to say in the essential block's place
 * (`undefined`: the block goes as any section does, whole when it changed).
 */
async function memoryTold(
  db: Executor,
  turn: { orgId: string; agentId: string; channelId: string },
  binding: { conversation: string },
  before: CliSessionDelivered | null,
  resume: boolean,
  essential: readonly MemoryLine[],
  text: string,
  prefetchedSaved?: readonly string[] | null,
): Promise<{ held?: HeldMemory; news?: string }> {
  const heading = essentialSection();
  const section = contextSections(text).get(heading);
  const lines = section ? essential.filter((l) => section.includes(l.line)) : [];
  if (!before || !resume) return { held: heldIn(lines, section ?? "") };
  // Withheld on this turn: the session is told to leave it, and hears it whole when it is back.
  if (!section && before.sections[heading]) return {};
  const had = before.memory;
  if (!had) return section ? { held: heldIn(lines, section) } : {};
  const mine =
    prefetchedSaved ?? (await savedHere(db, { ...turn, conversation: binding.conversation }, new Date(had.at)));
  const current = await currentMemoryLines(db, turn, [...Object.keys(had.held), ...mine], lines);
  const holds = holding(had.held, mine, current);
  // With no essential block there is nowhere to say what changed: the next recall of the item says it.
  if (!section)
    return {
      held: Object.fromEntries(
        Object.entries(holds).filter(([id, item]) => item.hash === memoryHash(current.get(id) ?? "")),
      ),
    };
  const { text: news, held } = memoryNews(holds, lines, current);
  return { held, news };
}

/** A computer brain's turn as the CLI session sends it, with how to close it. */
export interface CliSessionTurn<T> {
  turn: T;
  /** A session bound to its conversation: its turns are logged (`recordedBrain`, §9). */
  bound: boolean;
  /** The turn ran: one more turn on the binding. */
  ended(): Promise<void>;
  /** The turn failed: what it was to say is said again next turn. */
  failed(): Promise<void>;
  /** The CLI compacted the conversation during the turn: what the updates said is sent whole again next turn. */
  compacted(): Promise<void>;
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
  handoffChars?: number;
  /** What opened the conversation outside the system text (`opensConversation`). */
  openingChars?: number;
}

type TurnText = {
  system: string;
  conversation?: string;
  thisTurn?: string;
  handoff?: string;
  thisTurnFound?: string;
  thisTurnRecall?: string;
  thisTurnReferences?: readonly StandingText[];
  /** The blocks of the fixed part that hold until they change (`ContextBlock.standing`). */
  thisTurnStanding?: readonly StandingText[];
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
    /** The turn's system text is a quick answer's short one, not the agent's full one. */
    shortText?: boolean;
    references?: CliSessionDelivered["references"];
    /** The CLI compacts before it reads this turn: earlier updates are gone from the conversation. */
    compactFirst?: boolean;
    /** The turn is for someone the agent's workings were kept from (docs/adr/doug-0201-agents-answer-the-whole-team.md §3). */
    withheldFrom?: { personId: string | null };
  },
): Promise<CliSessionTurn<T>> {
  const none: CliSessionTurn<T> = {
    turn,
    bound: false,
    ended: async () => {},
    failed: async () => {},
    compacted: async () => {},
  };
  const session = turn.session;
  if (!on || !session?.id) return none;
  const binding = await memoizedRunRead(`cliBinding:${turn.orgId}:${turn.agentId}:${session.id}`, () =>
    bindingOfSession(db, turn.orgId, turn.agentId, session.id),
  );
  if (!binding) return none;
  const held = binding.delivered && options?.compactFirst ? resendContext(binding.delivered) : binding.delivered;
  // A brain that folds its history without saying so may have lost what an earlier turn said: it reads all of it.
  const saysCompaction = SAYS_COMPACTION.has(binding.brain);
  const hadMemory = session.resume && saysCompaction && !options?.withheldFrom ? held?.memory : undefined;
  const at = new Date();
  // Lean (§12): the agent's instructions and essential memory first, the product's mechanics as room allows.
  // Run `savedHere` concurrently with `essentialMemory` + `jobSkills` on resumed turns to save a serial DB round-trip.
  const [memory, dbSkills, prefetchedSaved] = await Promise.all([
    options?.withheldFrom
      ? null
      : essentialMemory(db, { orgId: turn.orgId, agentId: turn.agentId, channelId: turn.channelId }),
    jobSkills(db, turn.orgId, turn.agentId, options?.withheldFrom),
    hadMemory ? savedHere(db, { ...turn, conversation: binding.conversation }, new Date(hadMemory.at)) : null,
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
  const autoCliKnowledge = canLoadSkill && !readAnswer ? defaultKnowledgeCliSkills(dbSlugs, standing) : [];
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
    [turn.system, memory?.text, readAnswer ? "" : DELIVERY_RULE].filter(Boolean).join("\n\n"),
    undefined,
    {
      keepSkillsList,
    },
  );
  const shortSession = session.resume
    ? held?.shortText === true || held?.readAnswer === true
    : options?.shortText === true;
  const known =
    saysCompaction && !options?.withheldFrom
      ? await memoryTold(db, turn, binding, held, session.resume, memory?.lines ?? [], lean.text, prefetchedSaved)
      : null;
  const plan = planTurnContext(
    held,
    lean.text,
    session.resume,
    saysCompaction,
    opensConversation,
    known?.news === undefined ? undefined : new Map([[essentialSection(), known.news]]),
  );
  if (known?.held) plan.delivered.memory = { at: at.toISOString(), held: known.held };
  const conversation = [plan.opening, turn.conversation].filter(Boolean).join("\n\n");
  if (readAnswer) plan.delivered.readAnswer = true;
  if (shortSession) plan.delivered.shortText = true;
  const previous = session.resume ? held?.references : undefined;
  if (previous || options?.references) {
    plan.delivered.references = {
      rules: [...new Set([...(previous?.rules ?? []), ...(options?.references?.rules ?? [])])],
      wiki: [...new Set([...(previous?.wiki ?? []), ...(options?.references?.wiki ?? [])])],
    };
  }
  // Keep the authorized recall and named references, selected by block metadata only. The rest of the
  // search results stay available through search_context.
  const found = turn.thisTurnFound?.trim() ?? "";
  const now = turn.thisTurn?.trim() ?? "";
  const hasFound = found && now.endsWith(found);
  const whole = hasFound ? now.slice(0, -found.length).trim() : now;
  const recalled = hasFound ? (turn.thisTurnRecall ?? "") : "";
  const references = hasFound ? (turn.thisTurnReferences ?? []) : [];
  const told = session.resume ? held?.said : undefined;
  const { head, recall, said } = saysCompaction
    ? unsaid(whole, turn.thisTurnStanding ?? [], recalled, told, new Set(Object.keys(known?.held ?? {})), references)
    : {
        head: whole,
        recall: [recalled, ...references.map((r) => r.text)].filter(Boolean).join("\n\n"),
        said: undefined,
      };
  const keep = (delivered: CliSessionDelivered | null) => keepDelivered(db, binding, delivered);
  // Built-in knowledge (docs/adr/doug-0162-default-agent-knowledge.md): a skill folder for Claude Code, and for the
  // other CLIs a line in this turn when its words call for one. A workspace skill of the same slug takes its place.
  const matchedKnowledge = canLoadSkill
    ? matchingDefaultKnowledge([turn.trigger, whole].filter(Boolean).join("\n"), standing).filter(
        (k) => !dbSlugs.has(k.slug),
      )
    : [];
  const requestedBlock = canLoadSkill
    ? requestedSkillsBlock(resolveRequestedSkills(turn.trigger ?? "", dbSkills, DEFAULT_KNOWLEDGE))
    : "";
  const hint = defaultKnowledgeTurnHint(matchedKnowledge, readAnswer && !session.resume ? turn.trigger : undefined);
  // A guide the workspace itself calls for matches every message: named once, the session has it.
  const guides = matchedKnowledge.map((k) => k.slug).join(",");
  const knowledge = hint && told?.guides === guides ? "" : hint;
  if (said) plan.delivered.said = { ...said, ...(guides || told?.guides ? { guides: guides || told?.guides } : {}) };
  const thisTurn = [plan.update, head, requestedBlock, knowledge, recall].filter(Boolean).join("\n\n");
  // Persist `delivered` concurrently with the CLI launch; `ended()` and `failed()` wait for it so rollback/count never race.
  const kept = keep(plan.delivered).catch(() => {});
  const {
    thisTurnFound: _found,
    thisTurnRecall: _recall,
    thisTurnReferences: _references,
    thisTurnStanding: _standing,
    keepSkillsList: _keepSkills,
    ...rest
  } = turn;
  const weight: CliTurnWeight = {
    systemChars: plan.system.length,
    sections: Object.fromEntries([...contextSections(plan.system)].map(([h, text]) => [h, text.length])),
    dropped: lean.dropped,
    resumed: session.resume && wholeOf(plan.delivered) !== lean.text,
    ...(plan.opening ? { openingChars: plan.opening.length } : {}),
    updateChars: plan.update.length,
    thisTurnChars: thisTurn.length,
    ...(turn.handoff ? { handoffChars: turn.handoff.length } : {}),
  };
  return {
    turn: {
      ...(rest as T),
      system: plan.system,
      ...(conversation ? { conversation } : {}),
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
    compacted: async () => {
      await kept;
      await keep(resendContext(plan.delivered));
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
      else if (plan.delivered.said) {
        const { said: _unread, ...delivered } = plan.delivered;
        await keep(told ? { ...delivered, said: told } : delivered);
      }
    },
  };
}
