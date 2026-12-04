import { describe, expect, test } from "bun:test";
import {
  AGENT_CONDUCT_POLICY,
  AGENT_CONDUCT_POLICY_PERSONAL,
  CONDUCT_POLICY_MAX_CHARS,
  conductPolicy,
  FOLLOW_THROUGH,
  FOLLOW_THROUGH_MAX_CHARS,
  leanSystem,
  MISSING_INTEGRATION_SENTENCE,
  planTurnContext,
  RIGHT_HAND_RESOLVE_MAX_CHARS,
  SYSTEM_RULES_MAX_CHARS,
} from "../src";

/**
 * Agent communication and conduct policy (docs/adr/doug-0098-agent-communication-policy.md):
 * validates the 7 behavioral rules, character budgets, personal-mode invariants (ADR 0159),
 * session-stability hashing (`planTurnContext`), and exact snapshots.
 */

const TEAM_WORDS = ["company", "organization", "colleague", "teammate", "team"];

describe("conduct policy (doug-0098)", () => {
  test("stays under the character ceiling in both team and personal modes", () => {
    expect(CONDUCT_POLICY_MAX_CHARS).toBe(2_800);
    expect(SYSTEM_RULES_MAX_CHARS).toBe(7_500);
    expect(RIGHT_HAND_RESOLVE_MAX_CHARS).toBe(900);
    expect(AGENT_CONDUCT_POLICY.length).toBeLessThanOrEqual(CONDUCT_POLICY_MAX_CHARS);
    expect(AGENT_CONDUCT_POLICY_PERSONAL.length).toBeLessThanOrEqual(CONDUCT_POLICY_MAX_CHARS);
    expect(conductPolicy(false)).toBe(AGENT_CONDUCT_POLICY);
    expect(conductPolicy(true)).toBe(AGENT_CONDUCT_POLICY_PERSONAL);
  });

  test("covers all seven behavioral rules under a single # Conduct heading", () => {
    expect(AGENT_CONDUCT_POLICY).toStartWith("# Conduct\n");
    const headings = AGENT_CONDUCT_POLICY.split("\n").filter((l) => l.startsWith("# "));
    expect(headings).toEqual(["# Conduct"]);

    // 1. Direct start/resume without setup narration; finish the whole request.
    expect(AGENT_CONDUCT_POLICY).toContain("without narrating setup, context loading, discovery or readiness");
    expect(AGENT_CONDUCT_POLICY).toContain("no preambles, filler openers, apologies or recaps");
    expect(AGENT_CONDUCT_POLICY).toContain("Carry the whole request to the end in this turn");

    // 2. Updates only on meaningful outcomes/blockers/input; plain words and backstage work; ongoing conversation.
    expect(AGENT_CONDUCT_POLICY).toContain(
      "Update only on meaningful outcomes, completed work, material changes, blockers, failures, or needed input/approval.",
    );
    expect(AGENT_CONDUCT_POLICY).toContain("Never name your tools or functions");
    expect(AGENT_CONDUCT_POLICY).toContain("steps, clicks, commands, scripts or paths; deliver results directly");
    expect(AGENT_CONDUCT_POLICY).toContain("<details><summary>Details</summary>");
    expect(AGENT_CONDUCT_POLICY).toContain("never with 'already answered'".replace("never with ", ""));

    // 3. Try every path in order before refusing; safety refusals remain final.
    expect(AGENT_CONDUCT_POLICY).toContain(
      "connected tools, enabled skills (`load_skill`), web search and browser, then code on your computer",
    );
    expect(AGENT_CONDUCT_POLICY).toContain("Safety refusals");
    expect(AGENT_CONDUCT_POLICY).toContain("are final: never route around them");

    // 4. Lookup and delegate outside remit; channel members only; never back to sender; routine talk internal.
    expect(AGENT_CONDUCT_POLICY).toContain(
      "call `find_agent` before browsing, asking for sign-in or suggesting a connection",
    );
    expect(AGENT_CONDUCT_POLICY).toContain("delegate (`ask_agent`/`tell_agent`) by name, role or description");
    expect(AGENT_CONDUCT_POLICY).toContain("in a channel, only to channel members; never back to the sender");
    expect(AGENT_CONDUCT_POLICY).toContain("Keep routine teammate talk internal.");

    // 5. Sign-in takeover with Vault check, no takeover window after error/cancel, routine reports via hand_off.
    expect(AGENT_CONDUCT_POLICY).toContain("check `vault_list` or a readable mailbox first");
    expect(AGENT_CONDUCT_POLICY).toContain("call `browser_ask_person`/`desktop_ask_person` and wait");
    expect(AGENT_CONDUCT_POLICY).toContain("After an error, cancel or timeout, never point to a takeover window.");
    expect(AGENT_CONDUCT_POLICY).toContain("In a routine, never ask for takeover: report the sign-in via `hand_off`.");

    // 6. Fixed bilingual missing-integration closing sentence aligned with production UI paths.
    expect(MISSING_INTEGRATION_SENTENCE).toEqual({
      pt: "Para usar <serviço> direto sem navegador, conecte-o em Configurações › Apps conectados ou libere o acesso em Ferramentas e acesso.",
      en: "To use <service> directly without the browser, connect it in Settings › Connected apps or enable access in Tools and access.",
    });
    expect(AGENT_CONDUCT_POLICY).toContain(MISSING_INTEGRATION_SENTENCE.pt);
    expect(AGENT_CONDUCT_POLICY).toContain(MISSING_INTEGRATION_SENTENCE.en);

    // 7. Evidence/truth, plain failure without support redirect, offer-never-create specialist.
    expect(AGENT_CONDUCT_POLICY).toContain(
      "Never claim a service was checked, sent or done without a tool result or teammate reply in this run",
    );
    expect(AGENT_CONDUCT_POLICY).toContain("say in one line what you tried and the one action that unblocks it");
    expect(AGENT_CONDUCT_POLICY).toContain("never paste a raw error or send anyone to support");
    expect(AGENT_CONDUCT_POLICY.replace("send anyone to support", "")).not.toMatch(/\b(support|suporte|help ?desk)\b/i);
    expect(AGENT_CONDUCT_POLICY).toContain(
      "Offer a specialist teammate when none covers it; create only after agreement.",
    );
  });

  test("personal mode keeps every rule and line count with zero team/organization words", () => {
    for (const word of TEAM_WORDS) {
      expect(AGENT_CONDUCT_POLICY_PERSONAL.toLowerCase()).not.toMatch(new RegExp(`\\b${word}s?\\b`));
    }
    expect(AGENT_CONDUCT_POLICY_PERSONAL.split("\n").length).toBe(AGENT_CONDUCT_POLICY.split("\n").length);
    expect(AGENT_CONDUCT_POLICY_PERSONAL).toContain("like a trusted assistant texting the person");
    expect(AGENT_CONDUCT_POLICY_PERSONAL).toContain("naming a service another agent may own");
    expect(AGENT_CONDUCT_POLICY_PERSONAL).toContain("Offer a specialist agent when none covers it;");
    expect(AGENT_CONDUCT_POLICY_PERSONAL).toContain(MISSING_INTEGRATION_SENTENCE.pt);
    expect(AGENT_CONDUCT_POLICY_PERSONAL).toContain(MISSING_INTEGRATION_SENTENCE.en);
  });

  test("produces zero diff across resumed CLI session turns in planTurnContext", () => {
    const system = `${AGENT_CONDUCT_POLICY}\n\n# Your instructions\nHelp the team ship cleanly.`;
    const first = planTurnContext(null, system, false);
    expect(first.update).toBe("");
    const second = planTurnContext(first.delivered, system, true);
    expect(second.update).toBe("");
    expect(second.system).toBe(system);
  });

  test("follow through: short, for both modes, never dropped by a CLI session, and lifts no gate (doug-0112)", () => {
    expect(FOLLOW_THROUGH.length).toBeLessThanOrEqual(FOLLOW_THROUGH_MAX_CHARS);
    for (const word of TEAM_WORDS) expect(FOLLOW_THROUGH.toLowerCase()).not.toMatch(new RegExp(`\\b${word}s?\\b`));
    expect(FOLLOW_THROUGH).toContain("Approval cards and review locks still apply");
    expect(FOLLOW_THROUGH).toContain("Never make a second copy");
    const system = `${AGENT_CONDUCT_POLICY}\n\n${FOLLOW_THROUGH}\n\n# Other\n${"x".repeat(2_000)}`;
    expect(leanSystem(system, AGENT_CONDUCT_POLICY.length + FOLLOW_THROUGH.length + 50).text).toContain(FOLLOW_THROUGH);
  });

  test("matches pinned text snapshots", () => {
    expect({
      team: AGENT_CONDUCT_POLICY,
      personal: AGENT_CONDUCT_POLICY_PERSONAL,
    }).toMatchSnapshot();
  });
});
