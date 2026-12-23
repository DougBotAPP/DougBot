import { and, inArray, isNull, schema } from "@dougbot/db";
import { type DougCentralDeps, getDougCentralOverview } from "./doug-central";
import { DOUG_CENTRAL_BODY_MAX } from "./doug-central-act";
import { ValidationError } from "./errors";

/**
 * "Automático" (docs/adr/doug-0212-doug-central.md §5): which workspaces' Dougs a message seems meant for, by rules in
 * code over what this person already sees (their workspaces' names, the agents there, the decisions waiting on them).
 * No model reads the message here and nothing is sent: the person confirms or changes the choice, then sends.
 */

export type DougCentralRouteReason = "name" | "agent" | "decision" | "all";

export interface DougCentralRouteCandidate {
  orgId: string;
  score: number;
  reasons: DougCentralRouteReason[];
}

export interface DougCentralRoute {
  /** `none`: nothing points anywhere (or two point alike): the person picks. */
  mode: "one" | "several" | "all" | "none";
  /** What it suggests, best first; empty with `none`. */
  orgIds: string[];
  /** Every workspace with any reason, best first. */
  candidates: DougCentralRouteCandidate[];
}

export interface RouteWorkspace {
  orgId: string;
  name: string;
  /** Names and handles of its agents (besides its Doug). */
  agents: string[];
  /** Titles of the decisions waiting on the person there. */
  decisions: string[];
}

const STOP = new Set(
  (
    "a o as os um uma uns umas de do da dos das no na nos nas em por para pra pro com sem que e ou se me te lhe " +
    "eu voce voces ele ela eles elas meu minha seu sua nosso nossa isso isto esse essa este esta aquele aquela " +
    "the an and or of to in on for with from at by is are be it this that these those my your our their me you " +
    "doug dougs workspace workspaces"
  ).split(" "),
);
const ALL_WORDS = new Set(["todos", "todas", "cada", "all", "every", "everyone", "each"]);
const PLACE_WORDS = new Set([
  "workspace",
  "workspaces",
  "dougs",
  "empresas",
  "negocios",
  "times",
  "equipes",
  "clientes",
  "teams",
  "companies",
  "businesses",
]);

/** Lowercase, without accents, words only. */
export const normalizeRouteText = (text: string) =>
  ` ${text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

const words = (normalized: string) => normalized.split(" ").filter((w) => w.length >= 3 && !STOP.has(w));
const has = (normalized: string, phrase: string) => {
  const p = normalizeRouteText(phrase);
  return p.trim().length >= 3 && normalized.includes(p);
};

/** Pure: the ranking itself, the same for the same message and workspaces. */
export function rankDougCentralRoute(text: string, workspaces: readonly RouteWorkspace[]): DougCentralRoute {
  const said = normalizeRouteText(text);
  const saidWords = new Set(words(said));
  const tokens = said.trim().split(" ");
  if (tokens.some((t) => ALL_WORDS.has(t)) && tokens.some((t) => PLACE_WORDS.has(t)) && workspaces.length > 0) {
    return {
      mode: "all",
      orgIds: workspaces.map((w) => w.orgId),
      candidates: workspaces.map((w) => ({ orgId: w.orgId, score: 1, reasons: ["all"] })),
    };
  }
  // A name every workspace has (an agent called the same everywhere) points nowhere.
  const agentCount = new Map<string, number>();
  for (const w of workspaces)
    for (const a of new Set(w.agents.map((x) => normalizeRouteText(x).trim())))
      agentCount.set(a, (agentCount.get(a) ?? 0) + 1);
  const candidates: DougCentralRouteCandidate[] = [];
  for (const w of workspaces) {
    let score = 0;
    const reasons = new Set<DougCentralRouteReason>();
    if (has(said, w.name)) {
      score += 10;
      reasons.add("name");
    } else {
      const hits = words(normalizeRouteText(w.name)).filter((t) => saidWords.has(t)).length;
      if (hits > 0) {
        score += 4 * hits;
        reasons.add("name");
      }
    }
    for (const agent of new Set(w.agents)) {
      const key = normalizeRouteText(agent).trim();
      if (workspaces.length > 1 && (agentCount.get(key) ?? 0) >= workspaces.length) continue;
      if (has(said, agent)) {
        score += 3;
        reasons.add("agent");
      }
    }
    const decisionWords = new Set(w.decisions.flatMap((d) => words(normalizeRouteText(d))));
    const overlap = [...decisionWords].filter((t) => saidWords.has(t)).length;
    if (overlap > 0) {
      score += Math.min(overlap, 4);
      reasons.add("decision");
    }
    if (score > 0) candidates.push({ orgId: w.orgId, score, reasons: [...reasons] });
  }
  candidates.sort((a, b) => b.score - a.score || a.orgId.localeCompare(b.orgId));
  const named = candidates.filter((c) => c.reasons.includes("name"));
  if (named.length > 0)
    return { mode: named.length === 1 ? "one" : "several", orgIds: named.map((c) => c.orgId), candidates };
  const [first, second] = candidates;
  if (first && first.score >= 2 && (!second || second.score < first.score))
    return { mode: "one", orgIds: [first.orgId], candidates };
  return { mode: "none", orgIds: [], candidates };
}

/**
 * The suggestion for one person's message: only workspaces where they may write to the Doug now, ranked by what they
 * already see there. Nothing of one workspace is told to another: the answer holds only ids, scores and reasons.
 */
export async function suggestDougCentralRoute(
  deps: DougCentralDeps,
  userId: string,
  text: string,
): Promise<DougCentralRoute> {
  const body = text.trim();
  if (!body) throw new ValidationError("Write something to send", "doug_central.body_empty");
  if (body.length > DOUG_CENTRAL_BODY_MAX)
    throw new ValidationError(`At most ${DOUG_CENTRAL_BODY_MAX} characters`, "doug_central.body_too_long", {
      max: DOUG_CENTRAL_BODY_MAX,
    });
  const overview = await getDougCentralOverview(deps, userId, { skipInitiatives: true });
  const open = overview.workspaces.filter((w) => w.canTalk);
  const orgIds = open.map((w) => w.orgId);
  const agents = orgIds.length
    ? await deps.db
        .select({ orgId: schema.agents.orgId, name: schema.agents.name, handle: schema.agents.handle })
        .from(schema.agents)
        .where(
          and(
            inArray(schema.agents.orgId, orgIds),
            isNull(schema.agents.archivedAt),
            isNull(schema.agents.deletedAt),
            isNull(schema.agents.builtin),
          ),
        )
    : [];
  return rankDougCentralRoute(
    body,
    open.map((w) => ({
      orgId: w.orgId,
      name: w.name,
      agents: agents.filter((a) => a.orgId === w.orgId).flatMap((a) => [a.name, a.handle]),
      decisions: overview.decisions.filter((d) => d.orgId === w.orgId).map((d) => d.title),
    })),
  );
}
