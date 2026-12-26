import { and, eq, gte, inArray, isNull, lte, schema, sql } from "@dougbot/db";
import { invalidateBrandMissing } from "../cache";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishAgentsChanged } from "../events";
import { messageAt, uuidV7Window } from "../message-place";
import { PermanentJobError } from "../outbox";
import { type SkillDeps, saveSkill, teamSkillReader } from "../skills";
import type { DougSkillItem } from "./create";

const { agentSkills, agents, messages, skills } = schema;

/** What failed for good: the link holds no such skill now, or it is past the skill limits. Logged, never retried. */
export interface DougSkillsOutcome {
  installed: string[];
  given: string[];
  failed: { slug: string; code: string | null }[];
}

/**
 * The card is still being made (a job that ran while `useDougTeam`'s transaction was open, or not yet in `created`):
 * thrown so the outbox reads the card again, and the job installs then.
 */
export class DougTeamNotReady extends ConflictError {
  constructor(readonly state: string | null) {
    super(`The Doug team's card reads ${state ?? "nothing"}`, "doug_team.not_ready");
  }
}

/** A refusal that reading again won't change (`github.unreachable` and GitHub's limit are retried). */
const lasting = (error: unknown) =>
  (error instanceof ValidationError && error.code !== "github.unreachable" && error.code !== "github.limited") ||
  error instanceof ForbiddenError ||
  error instanceof NotFoundError;

/**
 * `doug_team.skills` (docs/adr/doug-0030-time-doug.md): one folder's third-party skills of a Doug team, installed from
 * their public links with the same reader as Settings › Skills' "From a GitHub link" (one read per
 * folder and one skill in memory at a time), each given to the agents that list it, its license kept in its
 * `metadata` and its updates left off so a change upstream never reaches a prompt without review. A skill it made is
 * marked `metadata.dougTeam` (its card's id), so Desfazer takes it back even from a job that failed halfway. A card
 * undone (`undone`, `denied`, `superseded`) installs nothing. A card still being made (`creating`) or not yet read
 * back (`pending`) throws, and the outbox reads it again; a network failure throws too (tried again later).
 *
 * A skill the workspace already has is only given, and marked when the team's own job or a repeat made it (so a
 * repeat after a failure takes up where it stopped, and Desfazer removes what that repeat brought too): one a person
 * installed before, even from the same link, keeps its `metadata` as it is and stays theirs. A card undone while this
 * job ran takes back what it just installed, with the deliveries of it.
 */
export async function installDougSkills(deps: SkillDeps, orgId: string, payload: Record<string, unknown>) {
  const cardId = String(payload.cardId ?? "");
  const userId = String(payload.userId ?? "");
  const url = String(payload.url ?? "");
  const items = (Array.isArray(payload.items) ? payload.items : []) as DougSkillItem[];
  if (!cardId || !userId || !url || items.length === 0) throw new PermanentJobError("doug_team.skills: bad payload");
  const out: DougSkillsOutcome = { installed: [], given: [], failed: [] };
  const cardWindow = uuidV7Window(cardId);
  const loadCard = (window: { from: Date; to: Date } | null) =>
    deps.db
      .select({
        state: sql<string>`${messages.meta}->'actionCard'->>'state'`,
        // What a try before this one already put on the card: a repeat adds none of them again.
        listed: sql<string[]>`coalesce(${messages.meta}->'actionCard'->'created'->'skillIds', '[]'::jsonb)`,
        // When the card was posted: a skill from this link made after it is this job's work (or a repeat's).
        since: messages.createdAt,
      })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          eq(messages.id, cardId),
          ...(window ? [gte(messages.createdAt, window.from), lte(messages.createdAt, window.to)] : []),
        ),
      );
  let [card] = await loadCard(cardWindow);
  if (!card && cardWindow) [card] = await loadCard(null);
  const listed = new Set<string>(Array.isArray(card?.listed) ? card.listed : []);
  // Undone, denied or replaced: nothing to install or give.
  if (card?.state === "undone" || card?.state === "denied" || card?.state === "superseded") return out;
  // Still being made (or the card not read back yet): the outbox reads it again.
  if (card?.state !== "created") throw new DougTeamNotReady(card?.state ?? null);
  const have = new Map(
    (
      await deps.db
        .select({
          id: skills.id,
          slug: skills.slug,
          metadata: skills.metadata,
          sourceUrl: skills.sourceUrl,
          createdAt: skills.createdAt,
        })
        .from(skills)
        .where(
          and(
            eq(skills.orgId, orgId),
            isNull(skills.ownerUserId),
            isNull(skills.deletedAt),
            inArray(
              skills.slug,
              items.map((i) => i.slug),
            ),
          ),
        )
    ).map((r) => [r.slug, r]),
  );
  const missing = items.filter((i) => !have.has(i.slug));
  const made = new Map<string, string>();
  const fresh = new Set<string>();
  let folder: Awaited<ReturnType<typeof teamSkillReader>> | undefined;
  if (missing.some((item) => item.dir)) {
    try {
      folder = await teamSkillReader(deps, userId, orgId, url);
    } catch (error) {
      // The parent can't be read as one (e.g. too many skills). Try the individual links.
      if (!lasting(error)) throw error;
    }
  }
  for (const item of missing) {
    try {
      const skill =
        item.dir && folder
          ? await folder(item.slug, item.dir)
          : await (await teamSkillReader(deps, userId, orgId, item.source))(item.slug);
      // Mark the same version we save so even an interrupted job leaves a receipt for Undo.
      const metadata = { ...skill.metadata, dougTeam: cardId, ...(item.license ? { license: item.license } : {}) };
      const { id } = await saveSkill(deps, userId, orgId, { ...skill, metadata });
      made.set(item.slug, id);
      if (!listed.has(id)) fresh.add(id);
      out.installed.push(item.slug);
    } catch (error) {
      if (!lasting(error)) throw error;
      out.failed.push({ slug: item.slug, code: (error as ValidationError).code ?? null });
    }
  }
  // A skill the workspace already has is given too; it is the team's — so Desfazer takes it back — only when one of
  // this job's tries put it here: marked with this card, or installed from the team's own link after the card was
  // posted (a repeat after a failure). One a person installed before, even from the same link, keeps its `metadata`
  // as it is and stays theirs.
  const toMark = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const row = have.get(item.slug);
    if (!row || made.has(item.slug)) continue;
    const meta = row.metadata ?? {};
    const marked = meta.dougTeam === cardId || toMark.has(row.id);
    const ours = marked || (row.sourceUrl === item.source && card !== undefined && row.createdAt > card.since);
    if (!ours) continue;
    // Counted on the receipt even when the mark was already there and the list missed it (a try that failed after
    // marking it).
    if (!listed.has(row.id)) fresh.add(row.id);
    if (marked) continue;
    toMark.set(row.id, { ...meta, dougTeam: cardId, ...(item.license ? { license: item.license } : {}) });
  }
  if (toMark.size === 1) {
    const [[id, metadata]] = [...toMark.entries()] as [[string, Record<string, unknown>]];
    await deps.db
      .update(skills)
      .set({ metadata })
      .where(and(eq(skills.orgId, orgId), eq(skills.id, id)));
  } else if (toMark.size > 1) {
    const values = sql.join(
      [...toMark.entries()].map(([id, metadata]) => sql`(${id}::uuid, ${JSON.stringify(metadata)}::jsonb)`),
      sql`, `,
    );
    await deps.db.execute(
      sql`update ${skills} set metadata = v.metadata from (values ${values}) as v(id, metadata) where ${skills.orgId} = ${orgId}::uuid and ${skills.id} = v.id`,
    );
  }
  // Given only to the team's agents still here.
  const allAgentIds = [...new Set(items.flatMap((i) => i.agentIds))];
  const live = new Set(
    allAgentIds.length === 0
      ? []
      : (
          await deps.db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt), inArray(agents.id, allAgentIds)))
        ).map((a) => a.id),
  );
  const assignments: { orgId: string; agentId: string; skillId: string; enabled: boolean }[] = [];
  const seenPairs = new Set<string>();
  for (const item of items) {
    const skillId = made.get(item.slug) ?? have.get(item.slug)?.id;
    const to = item.agentIds.filter((id) => live.has(id));
    if (!skillId || to.length === 0) continue;
    for (const agentId of to) {
      const pairKey = `${agentId}:${skillId}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      assignments.push({ orgId, agentId, skillId, enabled: true });
    }
    out.given.push(item.slug);
  }
  if (assignments.length > 0) {
    await deps.db
      .insert(agentSkills)
      .values(assignments)
      .onConflictDoUpdate({ target: [agentSkills.agentId, agentSkills.skillId], set: { enabled: true } });
  }
  // Desfazer during this job (a slow download): the card was undone after it was read, so what this try installed goes
  // with it, and its deliveries too. The card's lists keep nothing of it either.
  if (await undoneSince(deps, orgId, cardId, card.since)) {
    await takeBackInstalled(deps, orgId, cardId);
    return { installed: out.installed, given: [], failed: out.failed };
  }
  // The card's own lists, merged under a row lock so two folders' jobs at once each add theirs: the skills Desfazer
  // takes back (`skillIds`) and the ones that failed for good (`failedSkills`, which the receipt shows with its code).
  if (fresh.size > 0 || out.failed.length > 0) {
    await mergeCardCreated(deps, orgId, cardId, card.since, [...fresh], out.failed);
  }
  if (out.given.length > 0) await publishAgentsChanged(deps.pubsub, orgId);
  return out;
}

/** Whether the card reads undone now (it may have been undone while the job installed its skills). */
async function undoneSince(deps: SkillDeps, orgId: string, cardId: string, since: Date) {
  const load = (pruned: boolean) =>
    deps.db
      .select({ state: sql<string>`${messages.meta}->'actionCard'->>'state'` })
      .from(messages)
      .where(and(eq(messages.orgId, orgId), pruned ? messageAt(cardId, since) : eq(messages.id, cardId)));
  let [row] = await load(true);
  if (!row) [row] = await load(false);
  return row?.state === "undone" || row?.state === "denied" || row?.state === "superseded";
}

/**
 * What a card that was undone during its job installed: its skills marked with the card are deleted (as Desfazer would
 * have), and their deliveries to the agents go with them.
 */
async function takeBackInstalled(deps: SkillDeps, orgId: string, cardId: string) {
  const marked = sql`${skills.metadata}->>'dougTeam' = ${cardId}`;
  const mine = await deps.db
    .select({ id: skills.id })
    .from(skills)
    .where(and(eq(skills.orgId, orgId), marked, isNull(skills.deletedAt)));
  if (mine.length === 0) return;
  const ids = mine.map((s) => s.id);
  await deps.db
    .update(skills)
    .set({ deletedAt: new Date() })
    .where(and(eq(skills.orgId, orgId), inArray(skills.id, ids)));
  await deps.db.delete(agentSkills).where(and(eq(agentSkills.orgId, orgId), inArray(agentSkills.skillId, ids)));
  invalidateBrandMissing(orgId);
}

/** Adds to a created card's `created.skillIds` and `created.failedSkills`, reading it again under a row lock. */
async function mergeCardCreated(
  deps: SkillDeps,
  orgId: string,
  cardId: string,
  since: Date,
  skillIds: string[],
  failed: DougSkillsOutcome["failed"],
) {
  await deps.db.transaction(async (raw) => {
    const tx = raw as unknown as typeof deps.db;
    const loadForUpdate = (pruned: boolean) =>
      tx
        .select({ meta: messages.meta, createdAt: messages.createdAt })
        .from(messages)
        .where(and(eq(messages.orgId, orgId), pruned ? messageAt(cardId, since) : eq(messages.id, cardId)))
        .for("update");
    let [row] = await loadForUpdate(true);
    if (!row) [row] = await loadForUpdate(false);
    const meta = (row?.meta ?? {}) as Record<string, unknown>;
    const actionCard = (meta.actionCard ?? {}) as Record<string, unknown>;
    if (actionCard.state !== "created") return;
    const created = (actionCard.created ?? {}) as Record<string, unknown>;
    const push = (key: string, add: unknown[]) => [
      ...((Array.isArray(created[key]) ? created[key] : []) as unknown[]),
      ...add,
    ];
    const next = {
      ...actionCard,
      created: {
        ...created,
        ...(skillIds.length > 0 ? { skillIds: push("skillIds", skillIds) } : {}),
        ...(failed.length > 0 ? { failedSkills: push("failedSkills", failed) } : {}),
      },
    };
    await tx
      .update(messages)
      .set({ meta: { ...meta, actionCard: next } })
      .where(and(eq(messages.orgId, orgId), row ? messageAt(cardId, row.createdAt) : eq(messages.id, cardId)));
  });
}
