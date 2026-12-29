import { and, asc, desc, eq, inArray, isNull, lt, schema, sql } from "@dougbot/db";
import { modelInfo, parseCustomModel } from "@dougbot/providers";
import type { Agent } from "./agents";
import { canTalkTo, speakerOf } from "./audience";
import { DOUG_CENTRAL_TIMEOUT_MS, type DougCentralDeps, dougCentralMemberships, withinTime } from "./doug-central";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { can } from "./organizations";
import { enqueue } from "./outbox";
import { isRightHand, personalModel, thinkingAgent } from "./right-hand";
import { workRefusal } from "./standing";

const { agents, dougCouncils: councils, machineAccounts, providerCredentials, rightHandBrains } = schema;
export type CouncilRecord = typeof councils.$inferSelect;
type Opinion = CouncilRecord["members"][number];
type Seat = Pick<Opinion, "orgId" | "agentId" | "model">;
type Candidate = Omit<Opinion, "answer" | "revision">;
const same = (a: Seat, b: Seat) => a.orgId === b.orgId && a.agentId === b.agentId;
const active = inArray(councils.status, ["queued", "running"]);
export const COUNCIL_JOB = "doug_council.run";
export const COUNCIL_LIFETIME_MS = 4 * 60_000;
const HISTORY = 10;

export function councilModel(a: Pick<Agent, "brain" | "model">) {
  switch (a.brain) {
    case "model":
      return parseCustomModel(a.model)?.model ?? modelInfo(a.model)?.label ?? a.model;
    case "codex":
      return "Codex";
    case "antigravity":
      return "Gemini";
    case "claude_code":
      return "Claude";
    default:
      return null;
  }
}

function visible(row: CouncilRecord, roster: Candidate[]) {
  // Even the moderator's conclusions may quote a former participant.
  return row.members.every((m) => roster.some((a) => same(a, m)));
}

/** Only public profile fields. Never expose a credential id, a plan's account or private instructions. */
async function candidates(deps: DougCentralDeps, userId: string): Promise<Candidate[]> {
  const orgs = (await dougCentralMemberships(deps, userId)).filter(
    (m) => !workRefusal(m.standing) && can(m, "post") && can(m, "read"),
  );
  if (!orgs.length) return [];
  const allowed = new Map(orgs.map((m) => [m.orgId, speakerOf(m)]));
  const rows = await deps.db
    .select({
      id: agents.id,
      orgId: agents.orgId,
      role: agents.role,
      name: agents.name,
      ownerUserId: agents.ownerUserId,
      brain: agents.brain,
      brainModel: agents.brainModel,
      planForOthers: agents.planForOthers,
      model: agents.model,
      machineId: agents.machineId,
      brainAccountId: agents.brainAccountId,
      builtin: agents.builtin,
      credentialId: agents.credentialId,
    })
    .from(agents)
    .where(
      and(
        inArray(agents.orgId, [...allowed.keys()]),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        isNull(agents.operatorHoldAt),
      ),
    )
    .orderBy(asc(agents.createdAt), asc(agents.id));
  const accessible = rows.filter((row) => {
    const speaker = allowed.get(row.orgId);
    return Boolean(speaker && canTalkTo(row, userId, speaker));
  });
  const timeoutMs = deps.timeoutMs ?? DOUG_CENTRAL_TIMEOUT_MS;
  const rhOrgIds = [...new Set(accessible.filter((r) => isRightHand(r)).map((r) => r.orgId))];
  // Batch-load right-hand brain overrides, workspace API credentials, and plan accounts across all orgs in 3 queries
  // instead of N per-org `thinkingAgent` fanouts.
  type PersonalBrainRow = typeof rightHandBrains.$inferSelect;
  type PlanAccountRow = {
    id: string;
    orgId: string;
    machineId: string;
    createdBy: string | null;
    serves: string;
    status: string;
    accountRole: string;
  };
  let batched: {
    personalByOrg: Map<string, PersonalBrainRow>;
    orgsWithCred: Set<string>;
    planByKey: Map<string, PlanAccountRow>;
    orgsWithServingCandidate: Set<string>;
  } | null = null;
  if (rhOrgIds.length > 0) {
    const loaded = await withinTime(
      Promise.all([
        deps.db
          .select()
          .from(rightHandBrains)
          .where(and(inArray(rightHandBrains.orgId, rhOrgIds), eq(rightHandBrains.userId, userId))),
        deps.db
          .selectDistinct({ orgId: providerCredentials.orgId })
          .from(providerCredentials)
          .where(and(inArray(providerCredentials.orgId, rhOrgIds), isNull(providerCredentials.revokedAt))),
        deps.db
          .select({
            id: machineAccounts.id,
            orgId: machineAccounts.orgId,
            machineId: machineAccounts.machineId,
            createdBy: machineAccounts.createdBy,
            serves: machineAccounts.serves,
            status: machineAccounts.status,
            accountRole: machineAccounts.accountRole,
          })
          .from(machineAccounts)
          .where(inArray(machineAccounts.orgId, rhOrgIds)),
      ]),
      timeoutMs,
    ).catch(() => null);
    if (loaded) {
      const [personalRows, credRows, accountRows] = loaded;
      const personalByOrg = new Map(personalRows.map((r) => [r.orgId, r]));
      const orgsWithCred = new Set(credRows.map((r) => r.orgId));
      const planByKey = new Map<string, PlanAccountRow>();
      const orgsWithServingCandidate = new Set<string>();
      for (const acc of accountRows) {
        planByKey.set(`${acc.orgId}:${acc.id}`, acc);
        if (
          acc.status === "active" &&
          acc.accountRole !== "paused" &&
          (acc.serves === "everyone" || acc.createdBy === userId)
        ) {
          orgsWithServingCandidate.add(acc.orgId);
        }
      }
      batched = { personalByOrg, orgsWithCred, planByKey, orgsWithServingCandidate };
    }
  }
  const members = await Promise.all(
    accessible.map(async (row) => {
      let a: typeof row | null;
      if (!isRightHand(row)) {
        a = row;
      } else if (!batched) {
        a = await withinTime(thinkingAgent(deps.db, row, userId), timeoutMs).catch(() => null);
      } else {
        const own = batched.personalByOrg.get(row.orgId) ?? null;
        let needsServingLookup = false;
        if (!own) {
          const needsServing =
            (row.brain ?? "model") === "model"
              ? !row.credentialId && !batched.orgsWithCred.has(row.orgId)
              : row.brainAccountId
                ? (() => {
                    const ws = batched.planByKey.get(`${row.orgId}:${row.brainAccountId}`);
                    return Boolean(ws && ws.serves !== "everyone" && ws.createdBy !== userId);
                  })()
                : true;
          needsServingLookup = needsServing && batched.orgsWithServingCandidate.has(row.orgId);
        }
        if (needsServingLookup) {
          a = await withinTime(thinkingAgent(deps.db, row, userId), timeoutMs).catch(() => null);
        } else {
          const base = own
            ? {
                ...row,
                brain: own.brain,
                brainModel: personalModel(own, row),
                brainAccountId: own.brainAccountId,
              }
            : row;
          const plan = base.brainAccountId ? batched.planByKey.get(`${row.orgId}:${base.brainAccountId}`) : undefined;
          const planOwner = plan?.createdBy ?? null;
          const everyone = plan?.serves === "everyone";
          a = {
            ...base,
            machineId: plan?.machineId ?? null,
            ownerUserId: planOwner,
            ...(own ? { planForOthers: everyone || planOwner === userId } : plan ? { planForOthers: everyone } : {}),
          };
        }
      }
      if (!a || (a.brain !== "model" && (!a.machineId || (a.ownerUserId !== userId && !a.planForOthers)))) return null;
      const model = councilModel(a);
      if (!model) return null;
      return { orgId: row.orgId, agentId: row.id, name: row.name, role: row.role, model };
    }),
  );
  return members.filter((v): v is Candidate => v !== null);
}

function view(row: CouncilRecord) {
  const { id, status, question, members, agreement, disagreement, conclusion, createdAt } = row;
  return { id, status, question, members, agreement, disagreement, conclusion, createdAt: createdAt.toISOString() };
}

/** A crashed worker or a lost job must never leave the unique active slot occupied indefinitely. */
async function expire(deps: DougCentralDeps, userId: string) {
  const cutoff = new Date((deps.now?.() ?? new Date()).getTime() - COUNCIL_LIFETIME_MS);
  await deps.db
    .update(councils)
    .set({
      status: sql`case when exists (
    select 1 from jsonb_array_elements(${councils.members}) m where m->>'answer' is not null
  ) then 'partial' else 'failed' end`,
    })
    .where(and(eq(councils.userId, userId), active, lt(councils.createdAt, cutoff)));
}

export async function getCouncilBoard(deps: DougCentralDeps, userId: string) {
  const [roster, history] = await Promise.all([
    candidates(deps, userId),
    deps.db
      .select()
      .from(councils)
      .where(eq(councils.userId, userId))
      .orderBy(desc(councils.createdAt), desc(councils.id))
      .limit(HISTORY),
  ]);
  const now = (deps.now?.() ?? new Date()).getTime();
  for (const row of history) {
    if ((row.status === "running" || row.status === "queued") && now - row.createdAt.getTime() >= COUNCIL_LIFETIME_MS) {
      row.status = row.members.some((m) => m.answer) ? "partial" : "failed";
    }
  }
  return {
    candidates: roster,
    councils: history.filter((row) => visible(row, roster)).map(view),
  };
}

export async function startCouncil(
  deps: DougCentralDeps,
  userId: string,
  input: {
    members: Seat[];
    question: string;
    shareOpinions: boolean;
  },
) {
  const question = input.question.trim();
  if (
    !question ||
    question.length > 2000 ||
    input.members.length < 2 ||
    input.members.length > 3 ||
    new Set(input.members.map((m) => `${m.orgId}:${m.agentId}`)).size !== input.members.length
  ) {
    throw new ValidationError("Ask one question of two or three different agents");
  }
  const across = new Set(input.members.map((m) => m.orgId)).size > 1;
  if (across && input.shareOpinions !== true)
    throw new ForbiddenError("Confirm sharing the question and anonymous opinions");
  const roster = await candidates(deps, userId);
  const members = input.members.map((m) => {
    const a = roster.find((a) => same(a, m));
    if (!a) throw new ForbiddenError();
    if (a.model !== m.model) throw new ConflictError("The selected AI has changed");
    return { ...a, answer: null, revision: null };
  });
  const first = members[0];
  if (!first) throw new ValidationError("Choose a moderator");
  await expire(deps, userId);
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(councils)
      .values({ orgId: first.orgId, userId, question, status: "queued", members, shareOpinions: across })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ConflictError("You already have a council in progress");
    await enqueue(tx, {
      orgId: row.orgId,
      kind: COUNCIL_JOB,
      payload: { councilId: row.id },
      dedupeKey: `council:${row.id}`,
    });
    const old = await tx
      .select({ id: councils.id })
      .from(councils)
      .where(eq(councils.userId, userId))
      .orderBy(desc(councils.createdAt), desc(councils.id))
      .offset(HISTORY);
    if (old.length)
      await tx.delete(councils).where(
        and(
          eq(councils.userId, userId),
          inArray(
            councils.id,
            old.map((r) => r.id),
          ),
        ),
      );
    return view(row);
  });
}

export async function cancelCouncil(deps: DougCentralDeps, userId: string, id: string) {
  const [row] = await deps.db
    .update(councils)
    .set({ status: "cancelled" })
    .where(and(eq(councils.id, id), eq(councils.userId, userId), active))
    .returning();
  if (!row || !visible(row, await candidates(deps, userId))) throw new NotFoundError();
  return view(row);
}
