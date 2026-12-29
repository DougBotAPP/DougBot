import { and, asc, type Database, eq, gte, inArray, lt, schema } from "@dougbot/db";
import {
  type AiConnectionGrant,
  aiInventory,
  humanOversight,
  listAccessReviews,
  listAiIncidents,
  loadAgentReach,
  monthKey,
  OVERSIGHT_MONTHS_MAX,
  providerDataFlows,
  requireGovernanceReader,
  reviewDueAt,
  scoreImpactAssessment,
} from "../ai-governance";
import { ACCESS_COLUMNS, listsAgentTo } from "../audience";
import { type AuditSigningKey, verifyAuditChain } from "../audit-chain";
import type { EvidenceRange, EvidenceSignature, EvidenceSources } from "./sources";

/*
 * The evidence pack's sources from parts 1 and 2 of docs/adr/doug-0152-auditable-ai-governance.md, for one reader:
 * the chain checked with this server's checkpoint key, the manifest signed with that key, and the AI management
 * system's records as the governance hub shows them to that reader (who exports the audit reads the hub,
 * `canAccessGovernance`).
 */

/** The months (`2026-12`, UTC) a period touches, `to` exclusive. */
export function monthsOf(range: EvidenceRange): string[] {
  const out: string[] = [];
  const last = new Date(range.to.getTime() - 1);
  const at = new Date(Date.UTC(range.from.getUTCFullYear(), range.from.getUTCMonth(), 1));
  while (at <= last) {
    out.push(monthKey(at));
    at.setUTCMonth(at.getUTCMonth() + 1);
  }
  return out;
}

/** How many months back from `now`'s the monthly readers must look to reach the period's first, within their cap. */
const monthsBack = (range: EvidenceRange, now: Date) => {
  const n =
    (now.getUTCFullYear() - range.from.getUTCFullYear()) * 12 + (now.getUTCMonth() - range.from.getUTCMonth()) + 1;
  return Math.min(Math.max(n, 1), OVERSIGHT_MONTHS_MAX);
};

/** An access review open at some moment of the period. */
const overlaps = (r: { openedAt: string; closedAt: string | null }, range: EvidenceRange) =>
  new Date(r.openedAt) < range.to && (r.closedAt === null || new Date(r.closedAt) >= range.from);

export const DATA_FLOWS_NOTE =
  "The data classes are what the agents that used each provider can reach through their connections and tools, " +
  "not a reading of what their calls held.";

/** Signs with the server's audit key (Ed25519): the manifest's UTF-8 text as the key signs a checkpoint's. */
export function signerOf(key: () => Promise<AuditSigningKey>): EvidenceSources["sign"] {
  let loaded: Promise<AuditSigningKey> | undefined;
  const getKey = () => (loaded ??= key());
  return async (bytes): Promise<EvidenceSignature> => {
    const k = await getKey();
    return {
      algorithm: "ed25519",
      signature: k.sign(new TextDecoder().decode(bytes)),
      keyId: k.keyId,
      publicKey: k.publicKey,
    };
  };
}

export function governanceEvidenceSources(
  db: Database,
  ctx: { actorId: string; signingKey: () => Promise<AuditSigningKey>; now?: () => Date },
): Pick<
  EvidenceSources,
  | "integrity"
  | "inventory"
  | "impactAssessments"
  | "accessReviews"
  | "oversight"
  | "providerDataFlows"
  | "incidents"
  | "signingKeyId"
  | "sign"
> {
  const { actorId } = ctx;
  const now = () => ctx.now?.() ?? new Date();
  let loadedKey: Promise<AuditSigningKey> | undefined;
  const getKey = () => (loadedKey ??= ctx.signingKey());
  // The agents this reader sees, asked once per pack: the assessments are theirs.
  const inventories = new Map<string, ReturnType<typeof aiInventory>>();
  const seenIn = (orgId: string) => {
    let read = inventories.get(orgId);
    if (!read) {
      read = aiInventory(db, actorId, orgId, now());
      inventories.set(orgId, read);
    }
    return read;
  };
  return {
    integrity: async (orgId) => {
      await requireGovernanceReader(db, actorId, orgId);
      const key = await getKey();
      return { available: true, ...(await verifyAuditChain(db, orgId, {}, { publicKey: key.publicKey })) };
    },
    inventory: async (orgId) => ({ available: true, agents: await seenIn(orgId) }),
    impactAssessments: async (orgId, range) => {
      const ids = (await seenIn(orgId)).map((a) => a.agentId);
      const { aiImpactAssessments: t } = schema;
      const rows = ids.length
        ? await db
            .select()
            .from(t)
            .where(
              and(
                eq(t.orgId, orgId),
                inArray(t.agentId, ids),
                gte(t.assessedAt, range.from),
                lt(t.assessedAt, range.to),
              ),
            )
            .orderBy(asc(t.assessedAt), asc(t.id))
        : [];
      return {
        available: true,
        assessments: rows.map((r) => ({
          id: r.id,
          agentId: r.agentId,
          answers: r.answers,
          riskTier: r.riskTier,
          score: scoreImpactAssessment(r.answers).score,
          reviewEveryDays: r.reviewEveryDays,
          assessedBy: r.assessedBy,
          assessedAt: r.assessedAt.toISOString(),
          reviewDueAt: reviewDueAt(r).toISOString(),
        })),
      };
    },
    accessReviews: async (orgId, range) => {
      const summaries = (await listAccessReviews(db, actorId, orgId)).filter((r) => overlaps(r, range));
      if (summaries.length === 0) return { available: true, reviews: [] };
      const ordered = summaries.reverse();
      const reviewIds = ordered.map((s) => s.id);
      const { accessReviewItems, agents } = schema;
      const [membership, allItems] = await Promise.all([
        requireGovernanceReader(db, actorId, orgId),
        db
          .select()
          .from(accessReviewItems)
          .where(and(eq(accessReviewItems.orgId, orgId), inArray(accessReviewItems.reviewId, reviewIds)))
          .orderBy(asc(accessReviewItems.agentId), asc(accessReviewItems.scope)),
      ]);
      const agentIds = [...new Set(allItems.map((i) => i.agentId))];
      const agentRows = agentIds.length
        ? await db
            .select({ id: agents.id, name: agents.name, ...ACCESS_COLUMNS })
            .from(agents)
            .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds)))
        : [];
      const shown = new Map(agentRows.filter((a) => listsAgentTo(a, actorId, membership)).map((a) => [a.id, a]));
      const shownIds = [...shown.keys()];
      const reach = shownIds.length ? await loadAgentReach(db, orgId, shownIds) : new Map();
      const itemsByReview = new Map<string, typeof allItems>();
      for (const item of allItems) {
        const list = itemsByReview.get(item.reviewId);
        if (list) list.push(item);
        else itemsByReview.set(item.reviewId, [item]);
      }
      const reviews = ordered.map((review) => {
        const reviewItems = itemsByReview.get(review.id) ?? [];
        const reviewAgentIds = new Set<string>();
        for (const i of reviewItems) if (shown.has(i.agentId)) reviewAgentIds.add(i.agentId);
        const connection = new Map<string, AiConnectionGrant>();
        for (const agentId of reviewAgentIds) {
          const r = reach.get(agentId);
          if (r) for (const c of r.connections) connection.set(c.connectionId, c);
        }
        return {
          review,
          items: reviewItems.flatMap((i) => {
            const agent = shown.get(i.agentId);
            if (!agent) return [];
            const c = i.connectionId ? connection.get(i.connectionId) : undefined;
            return [
              {
                id: i.id,
                agentId: i.agentId,
                agentName: agent.name,
                connectionId: i.connectionId,
                connectionLabel: c?.label ?? null,
                connectionKind: c?.kind ?? null,
                connector: c?.connector ?? null,
                scope: i.scope,
                decision: i.decision,
                decidedBy: i.decidedBy,
                decidedAt: i.decidedAt?.toISOString() ?? null,
              },
            ];
          }),
        };
      });
      return { available: true, reviews };
    },
    oversight: async (orgId, range) => {
      const months = monthsOf(range);
      const o = await humanOversight(db, actorId, orgId, { months: monthsBack(range, now()) }, now());
      return {
        available: true,
        ...o,
        months: o.months.filter((m) => months.includes(m)),
        rows: o.rows.filter((r) => months.includes(r.month)),
      };
    },
    providerDataFlows: async (orgId, range) => {
      const months = monthsOf(range);
      const f = await providerDataFlows(db, actorId, orgId, { months: monthsBack(range, now()) }, now());
      return {
        available: true,
        note: DATA_FLOWS_NOTE,
        months: f.months.filter((m) => months.includes(m)),
        flows: f.flows.filter((r) => months.includes(r.month)),
      };
    },
    incidents: async (orgId) => ({ available: true, incidents: await listAiIncidents(db, actorId, orgId) }),
    signingKeyId: async () => (await getKey()).keyId,
    sign: signerOf(getKey),
  };
}
