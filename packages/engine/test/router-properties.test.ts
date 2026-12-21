import { expect, test } from "bun:test";
import { HANDLE_PATTERN } from "../src/agents";
import {
  DEFAULT_ROUTER_POLICY,
  FOR_EVERYONE_THRESHOLD,
  parseRouterJson,
  parseRouterOutput,
  type RoutingCandidate,
  routerPrompt,
  SOCIAL_REACTIONS,
  SPOKEN_TO_THRESHOLD,
  scoresOf,
  selectAgents,
  socialReaction,
  withAddressee,
} from "../src/router";

const policy = { ...DEFAULT_ROUTER_POLICY, maxHops: 3 };
const handles = ["doug", "junin", "sony", "none", "constructor"];
const team: RoutingCandidate[] = handles.map((handle) => ({
  agentId: `id-${handle}`,
  handle,
  name: handle,
  role: "",
  about: "",
}));
const scores = team.map(({ handle }) => ({ handle, score: 1 }));

// 1de35fc062, 2537bfc693. A named recipient and the absence of one must remain distinct.
test("every allowed candidate and no recipient round trip as distinct router choices", () => {
  for (const handle of handles) expect(HANDLE_PATTERN.test(handle)).toBe(true);
  for (let count = 1; count <= team.length; count++) {
    const candidates = team.slice(0, count);
    const input = {
      orgId: "o",
      channel: { id: "c", name: "geral", topic: "" },
      thread: [],
      message: { id: "m", author: "", body: "" },
      candidates,
    };
    const choices = routerPrompt(input).schema.properties.addressee.enum;
    expect(new Set(choices).size).toBe(count + 1);
    expect(choices).toContain("none");
    for (const addressee of choices)
      for (const authorUserId of ["person", null]) {
        const result = scoresOf({ ...input, authorUserId }, parseRouterJson({ addressee, needs_agent: 1, scores }));
        const to = count > 1 && authorUserId && addressee !== "none" ? `id-${addressee.replace(/^@/, "")}` : undefined;
        expect(result.addressee).toBe(to);
        expect(result.agents.map((a) => a.agentId)).toEqual(candidates.map((a) => a.agentId));
        for (const a of result.agents) expect(a.score).toBe(to && a.agentId !== to ? 0 : 1);
      }
  }
});

// 43e1fb5695, d3316957e7. One answer unless each agent is asked, with the cap applying to both.
test("no score, duplicate or order lets an outsider answer, or wakes an agent twice or beyond the cap", () => {
  for (let mask = 0; mask < 1 << team.length; mask++) {
    const candidates = team.filter((_, i) => mask & (1 << i));
    const allowed = new Set(candidates.map((a) => a.agentId));
    for (const list of [team, [...team].reverse()]) {
      const agents = list.flatMap(({ agentId }, i) => [0, 1 - i / 20, NaN, 0.2].map((score) => ({ agentId, score })));
      const ranked = list.map((a) => a.agentId).filter((id) => allowed.has(id));
      for (const maxAgents of [0, 1, 2, 4, 8])
        for (const forEveryone of [0, FOR_EVERYONE_THRESHOLD - Number.EPSILON, FOR_EVERYONE_THRESHOLD, 1]) {
          const picked = selectAgents(candidates, { agents, forEveryone }, { ...policy, maxAgents });
          const limit = forEveryone >= FOR_EVERYONE_THRESHOLD ? maxAgents : Math.min(maxAgents, 1);
          expect(picked).toEqual(ranked.slice(0, limit));
        }
    }
  }
});

// 29bd723336, 1de35fc062. The addressee changes scores only past its own bar and never on a broadcast.
test("uncertain addressing leaves the complete ranking alone and confidence bounds each rival", () => {
  const results = team.map(({ agentId }) => ({ agentId, score: 1 }));
  for (const { agentId } of team)
    for (const confidence of [0, 0.5, SPOKEN_TO_THRESHOLD - Number.EPSILON, SPOKEN_TO_THRESHOLD, 0.9, 1]) {
      for (const forEveryone of [0, FOR_EVERYONE_THRESHOLD, 1]) {
        const agents = results.flatMap((a) => [a, { ...a, score: 0 }]);
        const input = { agents, needsAgent: 1, forEveryone };
        const r = withAddressee(input, new Map([[agentId, confidence]]));
        if (forEveryone >= FOR_EVERYONE_THRESHOLD || confidence < SPOKEN_TO_THRESHOLD) {
          expect(r).toBe(input);
        } else {
          expect(r.addressee).toBe(agentId);
          expect(r.agents).toHaveLength(team.length);
          for (const a of r.agents) expect(a.score).toBeCloseTo(a.agentId === agentId ? 1 : 1 - confidence, 10);
          expect(selectAgents(team, r, policy)).toEqual([agentId]);
        }
      }
    }
});

// 5dcb646d67. The plan and the small model read the same already-answered signal.
test("direct and fenced router JSON agree at every policy boundary", () => {
  for (const n of [-1, 0, policy.continuityMinScore, policy.minScore, policy.clearPickScore, 1, 2]) {
    const raw = { scores, needs_agent: n, already_answered: n, needs_coordination: n, for_everyone: n };
    const direct = scoresOf({ candidates: team }, parseRouterJson(raw));
    for (const fence of ["", "```json\n", "```\n"]) {
      const result = scoresOf(
        { candidates: team },
        parseRouterOutput(fence + JSON.stringify(raw) + (fence ? "\n```" : "")),
      );
      expect(result).toEqual(direct);
      const p = Math.min(1, Math.max(0, n));
      expect([result.alreadyAnswered, result.needsCoordination, result.needsAgent, result.forEveryone]).toEqual([
        p,
        p,
        p,
        p,
      ]);
    }
  }
});

// da174235e8, 4cea49a49a. No free text in a reaction, and no question answered by emoji alone.
test("social reactions are from the fixed set in every spelling and never swallow a question", () => {
  for (const emoji of Object.keys(SOCIAL_REACTIONS)) {
    for (const text of [emoji, emoji.replace(/\uFE0F/g, ""), ` ${emoji} `]) {
      expect(parseRouterJson({ social: { react: true, emoji: text } }).social?.emoji).toBe(emoji);
      expect(socialReaction(text)).not.toBeNull();
      for (const mark of ["?", "？", "؟", "¿", "obrigado", "شكرا", "ありがとう", "thanks", "danke"]) {
        for (const combined of [text + mark, mark + text]) {
          expect(socialReaction(combined)).toBeNull();
          expect(parseRouterJson({ social: { react: true, emoji: combined } }).social).toBeUndefined();
        }
      }
    }
  }
});
