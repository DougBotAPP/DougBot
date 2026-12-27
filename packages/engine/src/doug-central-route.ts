import { and, inArray, isNull, schema } from "@dougbot/db";
import type { DougCentralRoute, DougCentralRouteCandidate, DougCentralRouteReason } from "@dougbot/ui/doug-central";
import { type DougCentralDeps, getDougCentralOverview } from "./doug-central";
import { DOUG_CENTRAL_BODY_MAX } from "./doug-central-act";
import { ValidationError } from "./errors";

/**
 * "Automático" (docs/adr/doug-0212-doug-central.md §5): which workspaces' Dougs a message seems meant for, by rules in
 * code over what this person already sees (their workspaces' names, the agents there, the decisions waiting on them).
 * No model reads the message here and nothing is sent: the person confirms or changes the choice, then sends.
 */

export type { DougCentralRoute, DougCentralRouteCandidate, DougCentralRouteReason } from "@dougbot/ui/doug-central";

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

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

/** Lowercase, without accents, words only. */
export const normalizeRouteText = (text: string) => {
  if (!hasNonAscii(text)) {
    return ` ${text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()} `;
  }
  const stripped = text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
  const cleaned = hasNonAscii(stripped)
    ? stripped.replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    : stripped.replace(/[^a-z0-9]+/g, " ").trim();
  return ` ${cleaned} `;
};

const words = (normalized: string) => normalized.split(" ").filter((w) => w.length >= 3 && !STOP.has(w));
const hasNormalized = (normalized: string, phraseNormalized: string, trimmedLen: number) =>
  trimmedLen >= 3 && normalized.includes(phraseNormalized);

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
  // Precompute each workspace's unique agent NFD normalizations once (instead of 3× per agent).
  const agentCount = new Map<string, number>();
  const precomputedAgents: { norm: string; key: string }[][] = [];
  for (const w of workspaces) {
    const rawSeen = new Set<string>();
    const keySeen = new Set<string>();
    const list: { norm: string; key: string }[] = [];
    for (const raw of w.agents) {
      if (rawSeen.has(raw)) continue;
      rawSeen.add(raw);
      const norm = normalizeRouteText(raw);
      const key = norm.trim();
      list.push({ norm, key });
      if (!keySeen.has(key)) {
        keySeen.add(key);
        agentCount.set(key, (agentCount.get(key) ?? 0) + 1);
      }
    }
    precomputedAgents.push(list);
  }
  const candidates: DougCentralRouteCandidate[] = [];
  for (const [i, w] of workspaces.entries()) {
    let score = 0;
    const reasons = new Set<DougCentralRouteReason>();
    const normName = normalizeRouteText(w.name);
    if (hasNormalized(said, normName, normName.length - 2)) {
      score += 10;
      reasons.add("name");
    } else {
      let hits = 0;
      for (const t of words(normName)) {
        if (saidWords.has(t)) hits++;
      }
      if (hits > 0) {
        score += 4 * hits;
        reasons.add("name");
      }
    }
    for (const { norm, key } of precomputedAgents[i] ?? []) {
      if (workspaces.length > 1 && (agentCount.get(key) ?? 0) >= workspaces.length) continue;
      if (hasNormalized(said, norm, key.length)) {
        score += 3;
        reasons.add("agent");
      }
    }
    if (w.decisions.length > 0 && saidWords.size > 0) {
      const seenDecisionWords = new Set<string>();
      let overlap = 0;
      for (const d of w.decisions) {
        for (const t of words(normalizeRouteText(d))) {
          if (saidWords.has(t) && !seenDecisionWords.has(t)) {
            seenDecisionWords.add(t);
            overlap++;
            if (overlap >= 4) break;
          }
        }
        if (overlap >= 4) break;
      }
      if (overlap > 0) {
        score += overlap;
        reasons.add("decision");
      }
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
  const agentsByOrg = new Map<string, string[]>();
  for (const a of agents) {
    let list = agentsByOrg.get(a.orgId);
    if (!list) {
      list = [];
      agentsByOrg.set(a.orgId, list);
    }
    list.push(a.name, a.handle);
  }
  const decisionsByOrg = new Map<string, string[]>();
  for (const d of overview.decisions) {
    let list = decisionsByOrg.get(d.orgId);
    if (!list) {
      list = [];
      decisionsByOrg.set(d.orgId, list);
    }
    list.push(d.title);
  }
  return rankDougCentralRoute(
    body,
    open.map((w) => ({
      orgId: w.orgId,
      name: w.name,
      agents: agentsByOrg.get(w.orgId) ?? [],
      decisions: decisionsByOrg.get(w.orgId) ?? [],
    })),
  );
}
