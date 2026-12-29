import { and, desc, type Executor, eq, isNull, or, schema, sql } from "@dougbot/db";
import { caches, cachesEnabled, hasOrgResource } from "../cache";
import { STUDIO_HEADINGS } from "../chess-studio";
import { memoryReviewSettingsOf } from "../context/memory-review";
import { houseSkillBody, houseSkillFiles, skillBodyOf } from "../doug-team/protected";
import { onDougTeamTexts } from "../doug-team/texts";
import { runsCode } from "../skills";
import { T3_CODER_HEADING } from "../t3-code/playbook";
import { WHO_GIVES_WORK_HEADING } from "../who-gives-work";
import { type MemoryLine, memoryLineOf, sessionMemorySql } from "./held-memory";
import { contextSections } from "./turn-context";

/**
 * A lean context for a CLI session (docs/adr/doug-0068-agent-as-cli-session.md §12), measured against the lab: one
 * system text under `SYSTEM_BUDGET` characters, the agent's own instructions and its essential memory always in it,
 * the product's mechanics only as room allows, no skills menu (the CLI lists its own skills), and "# This turn" kept
 * to the time, the place, why it was called and the authorized memory retrieved for this request.
 */

/** Most characters of a CLI session's system text. */
export const SYSTEM_BUDGET = 64_000;
/** Most characters of the essential memory that goes in every session. */
export const ESSENTIAL_MEMORY_BUDGET = 8_000;
/** Most skills one agent's CLI holds, the ones of its job first (matches runner cli-skills SKILLS_MAX). */
export const SKILLS_MAX_PER_AGENT = 100;
export const ESSENTIAL_HEADING = "# Your memory (essential)";
export const DELIVERY_HEADING = "# Delivering files";
/**
 * Every CLI session's rule on files (doug-0068 addendum 2026-12-01), the lab's own: a file the agent makes on its
 * computer is delivered by attaching it, never by a path or by its content pasted in the reply. Only what the person
 * asked for or needs as a file (addendum 2026-12-23 (3)): told to attach every file it made, an agent wrote a document
 * that repeated its own reply and uploaded its scratch script, a third of what it wrote.
 */
export const DELIVERY_RULE = `${DELIVERY_HEADING}
Before replying, deliver every requested or needed file via upload_file or create_artifact. Never substitute local paths or pasted contents. Keep chat-sized answers in chat alone. Keep working scripts and notes local unless requested.`;

const AVAILABLE_SKILLS_RE = /^Available skills/i;

/** Sections a CLI session never reads in its system text: the CLI does these itself, or the agent asks for them. */
const LEFT_OUT: readonly RegExp[] = [
  AVAILABLE_SKILLS_RE, // the CLI's own skills (§6), unless the brain doesn't consume native skill plugins
  /^Team memory/i, // searchable with search_context; essentials are the agent's own
  /^(Your teammates now|The team now|Their agents now)/i, // changes every turn: asked when needed
  /^Your open tasks/i,
  // The board moves with every card; the rule beside it says where to read it (`portal_board`).
  /^The clients' posts now$/i,
  // The CLI lists `react` with its own description, which says the same (doug-0068 addendum 2026-12-05).
  /^Reacting$/i,
];

export interface LeanSystemOptions {
  /** Keep `# Available skills` in the system text (for CLIs that do not consume `turn.skills` as a native plugin dir). */
  keepSkillsList?: boolean;
}

/**
 * Sections whose text follows the state of things (the place, the reminders waiting, what isn't set up): last, so a
 * new session's text starts with what is the same for every session of the agent and the provider's cached prefix
 * reaches further (doug-0068 addendum 2026-12-05).
 */
const VOLATILE = [
  /^Where you are/i,
  /^Keeping your word$/i,
  /^Not set up yet$/i,
  /^Memory review$/i,
  /^Your session$/i,
  /^Live meeting$/i,
  /^Secrets on your computer$/i,
  /^Saved in your Vault$/i,
];
/** What the agent keeps in mind: it changes as it learns, so it opens a conversation (doug-0068 addendum 2026-12-24). */
const ESSENTIAL_RE = /^Your memory \(essential\)$/i;
/** Sections about who the agent talks to, which another person's session doesn't share. */
const OF_THE_PERSON = [
  /^Who you talk to$/i,
  /^(Starting the team|Setting up their agents)$/i,
  /^Their own computer$/i,
  /^(Their first task|Someone new)$/i,
  /^Doug Central$/i,
  /^Team incident response$/i,
];
/**
 * Read at the start of the conversation rather than in the system text (doug-0068 addendum 2026-12-23): the tools and
 * the system text are what a provider caches for every session of the agent, and one different line there makes a new
 * session write all of it again.
 */
export const opensConversation = (heading: string) =>
  volatile(heading) || ESSENTIAL_RE.test(heading) || OF_THE_PERSON.some((r) => r.test(heading));

const volatile = (heading: string) => VOLATILE.some((r) => r.test(heading));

/** A section a CLI session never reads in its system text (`LEFT_OUT`): not dropped for want of room. */
export const leftOutOfCli = (heading: string, options?: LeanSystemOptions) =>
  LEFT_OUT.some((r) => !(options?.keepSkillsList && r === AVAILABLE_SKILLS_RE) && r.test(heading));

const exactly = (heading: string) => new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");

/** Sections that always stay, in this order of priority: who the agent is and how it works (doug-0068 §12, doug-0098). */
const FIRST = [
  /^Your (own )?instructions/i,
  // Anyone may give it work, whatever the instructions say (docs/adr/doug-0215-whoever-asks-is-heard.md).
  exactly(WHO_GIVES_WORK_HEADING),
  // What the agent is for, a few lines (docs/adr/doug-0162-agent-goal.md).
  /^Your goal$/i,
  /^The house's material$/i,
  /^The house's material is unavailable/i,
  /^Your memory \(essential\)/i,
  /^Conduct$/i,
  /^Follow through$/i,
  /^Security & data$/i,
  /^Approvals$/i,
  /^How you work/i,
  /^Delivering files$/i,
  /^How you resolve/i,
  // The rest of the system's own rules: short, and every agent's (doug-0142 §4).
  /^(Chat format|How to reply)/i,
  /^Instinct mode$/i,
  /^About (the organization|the person)/i,
  // Who each person is (docs/adr/doug-0201-agents-answer-the-whole-team.md).
  /^Who is who$/i,
  /^Instructions for /i,
  /^Rules people gave you/i,
  // What each client's work follows now (docs/adr/doug-0173-strategy-in-force.md).
  /^Strategies in force$/i,
  /^Where you are/i,
  // The date and the person's language: a line, never dropped for a playbook.
  /^Now$/i,
  /^What you can do/i,
  // Credentials already held or saved in the Vault: never dropped even on large coding playbooks.
  /^Secrets on your computer$/i,
  /^Saved in your Vault$/i,
  // A studio's or the coder's playbook (doug-0142 §4): kept before any unranked section (a long skills list, the
  // team), and in part when the room runs out.
  ...Object.values(STUDIO_HEADINGS).map(exactly),
  exactly(T3_CODER_HEADING),
  // Two short notes on the list above, before any unranked section.
  /^Writing to the wiki$/i,
  /^Your computer's tools$/i,
  // Where its work may be, other disks included: short, and without it the agent only knows its own folder (doug-0219).
  /^Your folders on the computer /i,
];

/** Least room worth keeping the start of a ranked section that doesn't fit whole (doug-0142 §4). */
const PART_MIN = 600;
/** Minimum room guaranteed for `# Your instructions` before reserving room for critical system sections. */
const INSTRUCTIONS_FLOOR = 12_000;
/** Sections that may grow large and must yield reserved space to critical system rules. */
const EXPANDABLE = [/^Your (own )?instructions/i, /^Your memory \(essential\)/i];
const isExpandable = (heading: string) => EXPANDABLE.some((r) => r.test(heading));
/** What ends a section kept only in part, so the agent knows the rest exists. */
export const PART_CUT_MARK = "\n[… the rest of this section did not fit]";

const rank = (heading: string) => {
  const i = FIRST.findIndex((r) => r.test(heading));
  return i === -1 ? FIRST.length : i;
};

/**
 * The system text cut to its budget: the left-out sections gone, then sections kept by priority (the preamble and
 * the `FIRST` ones, then the rest in their own order) while they fit; critical system sections reserve room so large
 * instructions or essential memory never evict them, and a `FIRST` one that doesn't fit whole keeps its first lines
 * and says the rest is missing (`cut`). What is kept stays in its original order, the `VOLATILE` ones moved last, so
 * the text is the same for the same inputs.
 */
export function leanSystem(
  system: string,
  budget = SYSTEM_BUDGET,
  options?: LeanSystemOptions,
): { text: string; dropped: string[]; cut: string[] } {
  const sections = [...contextSections(system)].filter(([heading]) => !leftOutOfCli(heading, options));
  const order = sections
    .map(([heading, text], i) => ({ heading, text, i, r: heading === "" ? -1 : rank(heading) }))
    .sort((a, b) => a.r - b.r || a.i - b.i);
  const preambleSize = order.filter((s) => s.r === -1).reduce((sum, s) => sum + s.text.length + 2, 0);
  const criticalSize = order
    .filter((s) => s.r > 0 && s.r < FIRST.length && !isExpandable(s.heading))
    .reduce((sum, s) => sum + s.text.length + 2, 0);
  const instructionsFloor = Math.min(INSTRUCTIONS_FLOOR, Math.floor(Math.max(0, budget - preambleSize) * 0.5));
  let remainingCritical = Math.min(criticalSize, Math.max(0, budget - preambleSize - instructionsFloor));
  let room = budget;
  const kept = new Map<number, string>();
  const dropped: string[] = [];
  /** Ranked sections kept only in part. */
  const cut: string[] = [];
  for (const s of order) {
    const expandable = s.r >= 0 && isExpandable(s.heading);
    const critical = s.r > 0 && s.r < FIRST.length && !expandable;
    const avail = expandable ? Math.max(0, room - remainingCritical) : room;
    if (s.text.length + 2 <= avail) {
      kept.set(s.i, s.text);
      room -= s.text.length + 2;
    } else if (s.r === 0 && avail > 100) {
      // Never drop the agent's own instructions completely if they exceed the remaining budget.
      const sliced = s.text.slice(0, avail - 2).trimEnd();
      kept.set(s.i, sliced);
      cut.push(s.heading);
      room -= sliced.length + 2;
    } else if (s.r > 0 && s.r < FIRST.length && avail >= PART_MIN) {
      // A ranked section keeps its start, whole lines up to the room left, rather than vanishing (doug-0142 §4).
      const head = s.text.slice(0, avail - 2 - PART_CUT_MARK.length);
      const cutAt = head.lastIndexOf("\n");
      const text = `${(cutAt > 0 ? head.slice(0, cutAt) : head).trimEnd()}${PART_CUT_MARK}`;
      kept.set(s.i, text);
      cut.push(s.heading);
      room -= text.length + 2;
    } else dropped.push(s.heading);
    if (critical) remainingCritical = Math.max(0, remainingCritical - (s.text.length + 2));
  }
  const left = [...contextSections(system).keys()].filter((h) => leftOutOfCli(h, options));
  const ordered = [
    ...sections.map((s, i) => [s, i] as const).filter(([[h]]) => !volatile(h)),
    ...sections.map((s, i) => [s, i] as const).filter(([[h]]) => volatile(h)),
  ];
  return {
    text: ordered
      .flatMap(([, i]) => {
        const text = kept.get(i);
        return text !== undefined ? [text] : [];
      })
      .join("\n\n"),
    dropped: [...left, ...dropped],
    cut,
  };
}

/**
 * The agent's essential memory: its own active items (pinned first, then the most used and the newest), whole, up to
 * `ESSENTIAL_MEMORY_BUDGET`, only what may be read in this conversation (an item tied to channels only in them;
 * never a person's own items). Null when it has none.
 */
export async function essentialMemory(
  db: Executor,
  where: { orgId: string; agentId: string; channelId: string },
  budget = ESSENTIAL_MEMORY_BUDGET,
): Promise<{ text: string; lines: MemoryLine[] } | null> {
  const { contextItems } = schema;
  if (cachesEnabled()) {
    const hasMemory = (await caches.contextPresence.getOrLoad(`${where.orgId}:`, async () => {
      const [row] = await db
        .select({ id: contextItems.id })
        .from(contextItems)
        .where(and(eq(contextItems.orgId, where.orgId), eq(contextItems.status, "active")))
        .limit(1);
      return Boolean(row);
    })) as boolean;
    if (!hasMemory) return null;
  }
  const reviewActive = (await memoryReviewSettingsOf(db, where.orgId)).interval > 0;
  const rows = await db
    .select({
      id: contextItems.id,
      inclusion: contextItems.inclusion,
      pinned: contextItems.pinned,
      createdAt: contextItems.createdAt,
      title: contextItems.title,
      content: contextItems.content,
    })
    .from(contextItems)
    .where(
      and(
        sessionMemorySql(where),
        reviewActive ? or(eq(contextItems.inclusion, "essential"), eq(contextItems.pinned, true)) : undefined,
      ),
    )
    .orderBy(
      sql`(${contextItems.inclusion} = 'essential') desc nulls last`,
      desc(contextItems.pinned),
      desc(contextItems.useCount),
      desc(contextItems.updatedAt),
    )
    .limit(200);
  const kept: { row: (typeof rows)[number]; line: string }[] = [];
  let room = budget;
  for (const r of rows) {
    const line = memoryLineOf(r);
    if (!line) continue;
    if (line.length + 1 > room) continue;
    kept.push({ row: r, line });
    room -= line.length + 1;
  }
  // Which ones go in follows their use; the order they are written in doesn't, or each item read would move the
  // others and the session would be told the same memory again.
  const first = (r: (typeof rows)[number]) => (r.inclusion === "essential" ? 2 : 0) + (r.pinned ? 1 : 0);
  const lines = kept
    .sort(
      (a, b) =>
        first(b.row) - first(a.row) ||
        a.row.createdAt.getTime() - b.row.createdAt.getTime() ||
        a.row.id.localeCompare(b.row.id),
    )
    .map((k) => ({ id: k.row.id, line: k.line }));
  return lines.length > 0
    ? {
        text: `${ESSENTIAL_HEADING}\nWhat you keep in mind in every conversation. For missing background, search your memory with search_context before you decide.\n${lines.map((l) => l.line).join("\n")}`,
        lines,
      }
    : null;
}

/** Safety cap below runner `SKILL_BODY_MAX` (65,536) so appended file indexes never drop a skill. */
const CLI_SKILL_BODY_CAP = 60_000;
const CLI_SKILL_LISTED_FILES = 40;

/**
 * Formats a skill body for CLI delivery (`turn.skills` / `--plugin-dir`): preserves protected house resolution via
 * `skillBodyOf` and appends a bounded index of attached house scripts/reference files so CLI sessions discover
 * `run_skill_script` / `read_skill_file` targets without needing a `load_skill` tool round-trip.
 */
function cliSkillBody(houseSkill: string | null, rawBody: string): string {
  const base = skillBodyOf({ houseSkill, body: rawBody });
  if (!base.trim() || !houseSkill) return base;
  const files = houseSkillFiles(houseSkill);
  const paths = Object.keys(files).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  if (paths.length === 0) return base;

  const header =
    "\n\n## Files in this skill\nScripts live on the server and run via `run_skill_script(skill, path, args)`; reference files are read via `read_skill_file(skill, path)`.";
  if (base.length + header.length >= CLI_SKILL_BODY_CAP - 40) return base;

  const candidateLines = paths
    .slice(0, CLI_SKILL_LISTED_FILES)
    .map((p) =>
      runsCode(p) ? `- ${p} (script: run with run_skill_script)` : `- ${p} (reference: read with read_skill_file)`,
    );

  if (paths.length > CLI_SKILL_LISTED_FILES) {
    const folded = new Map<string, number>();
    for (const p of paths.slice(CLI_SKILL_LISTED_FILES)) {
      const folder = `${p.split("/").slice(0, -1).slice(0, 2).join("/") || "."}/`;
      folded.set(folder, (folded.get(folder) ?? 0) + 1);
    }
    for (const [folder, count] of folded) {
      candidateLines.push(`- ${folder} (${count} more, list with read_skill_file)`);
    }
  }

  let out = `${base}${header}`;
  let added = 0;
  for (const line of candidateLines) {
    if (out.length + line.length + 1 > CLI_SKILL_BODY_CAP) break;
    out = `${out}\n${line}`;
    added++;
  }
  return added > 0 ? out : base;
}

export interface JobSkillsOptions {
  /** Include full skill bodies (`true`, default) or omit TOAST `body` when only slugs and descriptions are needed. */
  includeBody?: boolean;
}

export interface JobSkill {
  slug: string;
  description: string;
  body: string;
}

const JOB_SKILLS_CACHE_TTL_MS = 30_000;
const JOB_SKILLS_CACHE_MAX = 512;
let jobSkillsCache = new WeakMap<object, Map<string, { value: JobSkill[]; expires: number }>>();

onDougTeamTexts(() => {
  jobSkillsCache = new WeakMap();
});

/** Clears cached `jobSkills` results (all databases, or one specific database instance). */
export function clearJobSkillsCache(db?: object): void {
  if (db) jobSkillsCache.delete(db);
  else jobSkillsCache = new WeakMap();
}

/**
 * The skills enabled for the agent's job, for its CLI to hold (§6): person rules and the ones it made or learned,
 * then house skills, then those used most, up to `SKILLS_MAX_PER_AGENT`. Resolves protected house skill bodies via
 * `skillBodyOf`, appends bounded house file/script indexes, and omits only skills with an empty body.
 */
export async function jobSkills(
  db: Executor,
  orgId: string,
  agentId: string,
  /** A turn for someone the agent's workings were kept from: neither what it wrote itself nor others' own skills. */
  withheldFrom?: { personId: string | null },
  options?: JobSkillsOptions,
): Promise<JobSkill[]> {
  const { agentSkills, skillRevisions, skills } = schema;
  const includeBody = options?.includeBody ?? true;
  if (cachesEnabled()) {
    const hasSkills = await hasOrgResource(orgId, "skills", async () => {
      const [row] = await db
        .select({ id: skills.id })
        .from(skills)
        .where(and(eq(skills.orgId, orgId), isNull(skills.deletedAt)))
        .limit(1);
      return Boolean(row);
    });
    if (!hasSkills) return [];
  }
  const canCache = cachesEnabled() && !("rollback" in db);
  const cacheKey = canCache
    ? `${orgId}\0${agentId}\0${includeBody ? "1" : "0"}\0${withheldFrom ? `w:${withheldFrom.personId ?? ""}` : "open"}`
    : "";
  if (canCache) {
    const map = jobSkillsCache.get(db);
    const hit = map?.get(cacheKey);
    if (hit) {
      if (hit.expires > Date.now()) return hit.value.slice();
      map?.delete(cacheKey);
    }
  }
  const whereClause = and(
    eq(agentSkills.orgId, orgId),
    eq(agentSkills.agentId, agentId),
    eq(agentSkills.enabled, true),
    isNull(skills.deletedAt),
    withheldFrom
      ? and(
          sql`${skills.ownerAgentId} is distinct from ${agentId}::uuid`,
          or(isNull(skills.ownerUserId), eq(skills.ownerUserId, withheldFrom.personId ?? "")),
        )
      : undefined,
  );
  let result: JobSkill[];
  if (!includeBody) {
    const rows = await db
      .select({
        slug: skills.slug,
        houseSkill: skills.houseSkill,
        description: sql<string>`coalesce(${skillRevisions.description}, ${skills.description})`,
        hasBody: sql<boolean>`length(btrim(coalesce(${skillRevisions.body}, ${skills.body}, ''), E' \t\r\n')) > 0`,
      })
      .from(agentSkills)
      .innerJoin(skills, eq(skills.id, agentSkills.skillId))
      .leftJoin(
        skillRevisions,
        and(eq(skillRevisions.skillId, skills.id), eq(skillRevisions.revision, agentSkills.installedRevision)),
      )
      .where(whereClause)
      .orderBy(
        sql`coalesce((coalesce(${skillRevisions.metadata}, ${skills.metadata})->>'personRules')::boolean, false) desc`,
        sql`(${skills.ownerAgentId} = ${agentId}::uuid) desc nulls last`,
        sql`(${skills.houseSkill} is not null) desc`,
        desc(skills.useCount),
        skills.slug,
      )
      .limit(SKILLS_MAX_PER_AGENT);
    result = rows
      .filter((r) => r.hasBody || (r.houseSkill !== null && houseSkillBody(r.houseSkill).trim().length > 0))
      .map((r) => ({
        slug: r.slug,
        description: r.description,
        body: "",
      }));
  } else {
    const rows = await db
      .select({
        slug: skills.slug,
        houseSkill: skills.houseSkill,
        description: sql<string>`coalesce(${skillRevisions.description}, ${skills.description})`,
        body: sql<string>`coalesce(${skillRevisions.body}, ${skills.body})`,
      })
      .from(agentSkills)
      .innerJoin(skills, eq(skills.id, agentSkills.skillId))
      .leftJoin(
        skillRevisions,
        and(eq(skillRevisions.skillId, skills.id), eq(skillRevisions.revision, agentSkills.installedRevision)),
      )
      .where(whereClause)
      .orderBy(
        sql`coalesce((coalesce(${skillRevisions.metadata}, ${skills.metadata})->>'personRules')::boolean, false) desc`,
        sql`(${skills.ownerAgentId} = ${agentId}::uuid) desc nulls last`,
        sql`(${skills.houseSkill} is not null) desc`,
        desc(skills.useCount),
        skills.slug,
      )
      .limit(SKILLS_MAX_PER_AGENT);
    result = rows
      .map((r) => ({
        slug: r.slug,
        description: r.description,
        body: cliSkillBody(r.houseSkill, r.body),
      }))
      .filter((s) => s.body.trim().length > 0);
  }
  if (canCache) {
    let map = jobSkillsCache.get(db);
    if (!map) {
      map = new Map();
      jobSkillsCache.set(db, map);
    }
    if (map.has(cacheKey)) {
      map.delete(cacheKey);
    } else if (map.size >= JOB_SKILLS_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(cacheKey, { value: result, expires: Date.now() + JOB_SKILLS_CACHE_TTL_MS });
  }
  return result.slice();
}
