import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { unwrapToolCall } from "../src/cli-session/tool-catalog";
import {
  classifyResearchTool,
  isBlockedInSynthesis,
  noteResearchStep,
  RESEARCH_BUDGET,
  type ResearchBudgetState,
  resumeResearchBudget,
  unwrapToolInvocation,
} from "../src/research-budget";

const source = new URL("../../../SELF_HOSTING.md", import.meta.url);
const guide = readFileSync(source, "utf8");
const chapters = guide
  .split(/\n\n+/)
  .filter((text) => text.length > 100)
  .slice(0, 32);
const call = (content: string) => ({
  name: "web_fetch",
  input: { url: source.href, section: content.split("\n")[0] },
  content,
  isError: false,
});

test("2fa8155e52: a batched read costs the same through every accepted CLI argument spelling", () => {
  const paths = chapters.map((chapter) => chapter.split("\n")[0]);
  for (let n = 1; n <= paths.length; n++) {
    const args = { queries: paths.slice(0, n) };
    const name = "search_context";
    const expected = unwrapToolInvocation(name, args);
    expect(expected[0]?.weight).toBe(Math.min(n, 20));
    for (const key of ["name", "tool", "tool_name"]) {
      for (const input of [
        { arguments: args },
        { args },
        { input: args },
        { parameters: args },
        { arguments: JSON.stringify(args) },
        args,
      ]) {
        const named = { [key]: name, ...input };
        const cli = unwrapToolCall(named);
        expect(cli).toEqual({ ok: true, name, input: args });
        expect(unwrapToolInvocation("mcp__agentes__tool_call", named)).toEqual(expected);
      }
    }
    expect(unwrapToolInvocation("use_tool", { arguments: { tool: name, arguments: args } })).toEqual(expected);
  }
  expect(paths.length).toBeGreaterThan(1);
});

test("inherited JS fields cannot inject invalid research categories", () => {
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    expect([null, "search", "read", "memory", "document"]).toContain(classifyResearchTool(name));
  }
});

test("2fa8155e52: bounded research, irreversible synthesis until resume, conserved usage and evidence", () => {
  const { maxCalls, maxTargets, maxEvidenceEntries, synthesisTurns, maxBlockedSynthesisSteps } = RESEARCH_BUDGET;
  for (const first of chapters) {
    for (const cycle of [[first], chapters.slice(chapters.indexOf(first))]) {
      let state: ResearchBudgetState | undefined;
      let warnings = 0;
      const maxTurns = maxCalls + synthesisTurns;
      for (let turn = 1; turn <= maxCalls; turn++) {
        const step = call(cycle[(turn - 1) % cycle.length] as string);
        const before = JSON.stringify(state);
        const next = noteResearchStep(state, turn, [step], { maxTurns });
        expect(JSON.stringify(state)).toBe(before);
        state = next.state;
        expect(state.totalCalls).toBe(turn);
        expect(Object.values(state.byCategory).reduce((a, b) => a + b, 0)).toBe(turn);
        expect(state.evidence.length).toBeLessThanOrEqual(maxEvidenceEntries);
        expect(state.seenTargets.length).toBeLessThanOrEqual(maxTargets);
        if (next.action === "warn") warnings++;
        expect(warnings).toBeLessThanOrEqual(1);
        if (state.phase !== "synthesis") continue;
        expect(state.endAt).toBe(Math.min(maxTurns, turn + synthesisTurns));
        expect(isBlockedInSynthesis(state, step)).toBe(true);
        expect(isBlockedInSynthesis(state, { name: "remember", input: {} })).toBe(false);
        for (let i = 1; i <= maxBlockedSynthesisSteps; i++) {
          const retry = noteResearchStep(state, turn + i, [{ ...step, blockedByBudget: true }], { maxTurns });
          state = retry.state;
          expect(state.phase).toBe("synthesis");
          expect(state.totalCalls).toBe(turn);
          expect(retry.action === "stop").toBe(i === maxBlockedSynthesisSteps);
        }
        const resumed = resumeResearchBudget(state);
        expect(resumed?.priorCalls).toBe(turn);
        expect(resumed?.totalCalls).toBe(0);
        expect(resumed?.evidence).toEqual(state.evidence);
        expect(resumed?.seenBloom).toBe(state.seenBloom);
        expect(resumed?.seenTargets).toEqual(state.seenTargets);
        break;
      }
      expect(state?.phase).toBe("synthesis");
    }
  }
});

test("the web reads through default_api:web_fetch spend exactly the same budget as direct reads", () => {
  for (const chapter of chapters) {
    const { name, input } = call(chapter);
    const wrapped = { tool: `default_api:${name}`, arguments: input };
    const direct = unwrapToolInvocation(name, input);
    expect(unwrapToolInvocation("use_tool", wrapped)).toEqual(direct);
    expect(unwrapToolInvocation("tool_call", wrapped)).toEqual(direct);
    expect(unwrapToolInvocation(wrapped.tool, input)).toEqual(direct);
  }
});
