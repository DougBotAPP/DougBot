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
    expect(SYSTEM_RULES_MAX_CHARS).toBe(7_900);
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

    // 0. The precedence every other rule defers to comes first (doug-0142 §1).
    expect(AGENT_CONDUCT_POLICY.split("\n")[1]).toStartWith(
      "- Priority when rules conflict: 1) security, permissions, # Approvals",
    );

    // 1. Direct start/resume without setup narration; finish the whole request.
    expect(AGENT_CONDUCT_POLICY).toContain("without narrating setup, context loading, discovery or readiness");
    expect(AGENT_CONDUCT_POLICY).toContain("no preambles, filler openers, apologies or recaps");
    expect(AGENT_CONDUCT_POLICY).toContain("Carry the whole request to the end in this turn");

    // 2. Updates only on meaningful outcomes/blockers/input; plain words and backstage work; ongoing conversation.
    expect(AGENT_CONDUCT_POLICY).toContain(
      "Update only on outcomes, finished work, material changes, blockers, failures or needed input/approval.",
    );
    expect(AGENT_CONDUCT_POLICY).toContain("Never name your tools or functions");
    expect(AGENT_CONDUCT_POLICY).toContain("steps, clicks or commands; deliver results");
    expect(AGENT_CONDUCT_POLICY).toContain("<details><summary>Details</summary>");
    expect(AGENT_CONDUCT_POLICY).toContain("never with 'already answered'".replace("never with ", ""));

    // 3. One execution order (doug-0142 §3): skill, connected tool, web/browser, code; safety refusals remain final.
    expect(AGENT_CONDUCT_POLICY).toContain(
      "Work in this order: a fitting listed skill (load it first), a connected app's tool, the web or your browser, then code on your computer; ask for a connection or permission only after.",
    );
    expect(AGENT_CONDUCT_POLICY).toContain("Safety refusals");
    expect(AGENT_CONDUCT_POLICY).toContain("are final: never route around them");

    // 4. Lookup and delegate outside remit; channel members only; never back to sender; routine talk internal.
    expect(AGENT_CONDUCT_POLICY).toContain("find its owner and ask or hand it over");
    expect(AGENT_CONDUCT_POLICY).toContain("in a channel, only to channel members; never back to the sender");
    expect(AGENT_CONDUCT_POLICY).toContain("Keep routine teammate talk internal.");

    // 5. Sign-in: a saved login or a mailbox code, else the person's hands; no takeover window after an error; a
    // routine reports it.
    expect(AGENT_CONDUCT_POLICY).toContain(
      "use a saved login or a mailbox code, else hand that step to the person and wait",
    );
    expect(AGENT_CONDUCT_POLICY).toContain("(a routine reports it)");
    expect(AGENT_CONDUCT_POLICY).toContain("After an error, cancel or timeout, never point to a takeover window.");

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
    expect(FOLLOW_THROUGH).toContain("only # Approvals and review locks make you wait");
    expect(FOLLOW_THROUGH).toContain("Never make a second copy");
    const system = `${AGENT_CONDUCT_POLICY}\n\n${FOLLOW_THROUGH}\n\n# Other\n${"x".repeat(2_000)}`;
    expect(leanSystem(system, AGENT_CONDUCT_POLICY.length + FOLLOW_THROUGH.length + 50).text).toContain(FOLLOW_THROUGH);
  });

  test("names no tool, so it is the same for every agent and never cites one the run lacks (doug-0142 §2)", () => {
    for (const text of [AGENT_CONDUCT_POLICY, AGENT_CONDUCT_POLICY_PERSONAL, FOLLOW_THROUGH]) {
      // A tool name is a snake_case word in backticks or bare (`load_skill`, find_agent, mail_*).
      expect(text).not.toMatch(/`[a-z]+_[a-z_*]+`/);
      expect(text).not.toMatch(
        /\b(load_skill|find_agent|ask_agent|tell_agent|vault_list|browser_ask_person|desktop_ask_person|hand_off|request_connection|request_permission|mail_\*?)\b/,
      );
    }
    // Follow through defers to # Approvals instead of listing what waits (an agent set to never ask waits for none).
    expect(FOLLOW_THROUGH).toContain("only # Approvals and review locks make you wait");
    expect(FOLLOW_THROUGH).not.toContain("plus money, publishing and outside messages");
  });

  test("matches pinned text snapshots", () => {
    expect({
      team: AGENT_CONDUCT_POLICY,
      personal: AGENT_CONDUCT_POLICY_PERSONAL,
    }).toMatchSnapshot();
  });
});
