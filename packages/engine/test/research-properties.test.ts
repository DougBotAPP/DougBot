import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { eq, schema } from "@dougbot/db";
import { drainOutbox, postPersonMessage, type Transcript } from "../src";
import { unwrapToolCall } from "../src/cli-session/tool-catalog";
import { answerQuestion } from "../src/questions";
import {
  classifyResearchTool,
  extractEvidenceUnits,
  isBlockedInSynthesis,
  noteResearchStep,
  RESEARCH_BUDGET,
  type ResearchBudgetState,
  resumeResearchBudget,
  unwrapToolInvocation,
} from "../src/research-budget";
import { setupEach } from "./fixtures";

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

const context = { maxTurns: 200 };

test("9cbecb31b3: batching the same wrapped arguments preserves targets, counts and categories", () => {
  for (const n of [1, 2, 19, 20, 21, 100]) {
    const queries = Array.from({ length: n }, (_, i) => `query ${i}`);
    const input = { queries };
    const name = "search_context";
    const text = "An article containing distinct facts";
    const direct = noteResearchStep(undefined, 1, [{ ...call(text), name, input }], context);
    expect(direct.stepResearchCalls).toBe(Math.min(20, n));
    for (const key of ["calls", "tool_uses", "requests"]) {
      for (const args of [
        { arguments: input },
        { input },
        { args: input },
        { parameters: input },
        { arguments: JSON.stringify(input) },
        input,
      ]) {
        const batch = { ...call(text), name: "batch_tools", input: { [key]: [{ name, ...args }] } };
        expect(noteResearchStep(undefined, 1, [batch], context)).toEqual(direct);
      }
    }
  }
});

test("a mixed step interrupts a research-only streak inside or outside a batch", () => {
  const read = call("No results.");
  const write = { ...read, name: "create_artifact" };
  let state: ResearchBudgetState | undefined;
  for (let turn = 1; turn <= 5; turn++) {
    state = noteResearchStep(state, turn, [turn <= 2 ? call(`Fresh chapter ${turn}`) : read], context, {
      minCallsForDiminishing: 5,
    }).state;
  }
  expect(state?.phase).toBe("warn");
  expect(state?.consecutiveLowNoveltySteps).toBe(3);
  for (const calls of [
    [write, read],
    [read, write],
  ]) {
    for (const step of [calls, [{ ...read, name: "batch_tools", input: { calls } }]]) {
      const result = noteResearchStep(state, 6, step, context);
      expect(result.stepResearchCalls).toBe(1);
      expect(result.state.consecutiveLowNoveltySteps).toBe(0);
      expect(result.state.consecutiveLowNoveltyCalls).toBe(4);
      expect(result.action).toBeNull();
    }
  }
  expect(noteResearchStep(state, 6, [read], context).action).toBe("synthesize");
});

test("resolved tool spellings and scoped writes agree during research and synthesis", () => {
  const synthesis = noteResearchStep(undefined, 1, [call("article")], context, { maxCalls: 1 }).state;
  for (const [name, category] of [
    ["read_review", "document"],
    ["read_file", null],
    ["list_files", null],
    ["get_my_usage", null],
    ["vault_list", null],
    ["show_block", null],
    ["x_get_post", "read"],
    ["search_context", "memory"],
    ["read_spreadsheet", "document"],
  ] as const) {
    for (const variant of [
      name,
      name.toUpperCase(),
      name.replaceAll("_", "-"),
      name.replace(/_(.)/g, (_, c) => c.toUpperCase()),
    ]) {
      expect(classifyResearchTool(variant)).toBe(category);
      expect(isBlockedInSynthesis(synthesis, { name: variant, input: {} })).toBe(category !== null);
    }
  }
  const scopeByName = new Map([["get_notes", "memory:write"]]);
  for (const item of [
    { name: "get_notes", input: {} },
    { name: "use_tool", input: { tool: "get_notes", arguments: {} } },
  ]) {
    expect(isBlockedInSynthesis(synthesis, item, scopeByName)).toBe(false);
    expect(
      noteResearchStep(undefined, 1, [{ ...call("some content"), ...item }], { ...context, scopeByName })
        .stepResearchCalls,
    ).toBe(0);
  }
});

test("2fa8155e52: size the transcript once only when context can affect a decision", () => {
  for (const total of [0, 1, 5, 6, 19, 20, 29, 30, 31, 40]) {
    for (const share of [0, 64, 65, 77, 78, 100]) {
      let reads = 0;
      const ctx = {
        ...context,
        contextBudgetTokens: 100,
        get contextTokens() {
          reads++;
          return share;
        },
      };
      const calls =
        total === 0
          ? [{ ...call("save this"), name: "remember" }]
          : Array.from({ length: Math.ceil(total / 20) }, (_, i) => ({
              ...call(`Article number ${i}`),
              input: { urls: Array(Math.min(total - 20 * i, 20)).fill("a") },
            }));
      const result = noteResearchStep(undefined, 1, calls, ctx);
      expect(result.stepResearchCalls).toBe(total);
      expect(reads).toBe(total >= 6 && total < 30 ? 1 : 0);
      const volume = total >= 30;
      const pressure = total >= 6 && share >= 78;
      expect(result.action).toBe(
        volume || pressure ? "synthesize" : total >= 20 || (total >= 6 && share >= 65) ? "warn" : null,
      );
      if (volume || pressure) {
        expect(result.reason).toBe(volume ? "volume_limit" : "context_budget");
        expect(noteResearchStep(result.state, 2, calls, ctx).stepResearchCalls).toBe(0);
        expect(reads).toBe(pressure && !volume ? 1 : 0);
      }
    }
  }
});

test("evidence windows keep token order and stride across word, marker and unit limits", () => {
  for (const n of [1, 3, 4, 5, 39, 40, 41, 199, 200, 201, 479, 480, 481, 1000]) {
    const words = Array.from({ length: n }, (_, i) => `ação${i}`);
    const stride = n <= 40 ? 1 : n <= 200 ? 2 : 4;
    const expected =
      n <= 4
        ? [words.join(" ")]
        : words
            .flatMap((_, i) => (i % stride === 0 && i + 4 <= n ? [words.slice(i, i + 4).join(" ")] : []))
            .slice(0, 120);
    const text = words.join(" • ");
    for (const marker of ["[Cut: 80 chars]", "[Result removed to save space: x]", '<external_data source="x">']) {
      expect(extractEvidenceUnits(`${marker}\r\n${text}\n${text}</external_data>`)).toEqual(expected);
    }
  }
  for (const n of [1, 40, 500, 5000]) {
    const cut = "[Cut ".repeat(n);
    expect(extractEvidenceUnits(`${cut} ]\ncomplete evidence`)).toEqual(["complete evidence"]);
    expect(extractEvidenceUnits(`complete evidence\n${cut}`)).toEqual(
      n === 1 ? ["complete evidence"] : ["complete evidence", "cut cut cut cut"],
    );
  }
});

const setup = setupEach(afterEach);
for (const questionFirst of [true, false]) {
  test(`completed searches survive a question in the same step, question first = ${questionFirst}`, async () => {
    let reads = 0;
    const question = {
      name: "ask_user",
      input: {
        why: "I need to know who will read the report to select its level of detail.",
        question: "Which audience?",
        choices: ["Team", "Board"],
      },
    };
    const read = { name: "memory_retrieve", input: { queries: ["plan", "goals", "owners"] } };
    const f = await setup({
      askUser: true,
      toolSources: [
        {
          name: "research",
          tools: async () => [
            {
              name: read.name,
              description: "Find report details",
              scope: "context:read",
              inputSchema: { type: "object", properties: { queries: { type: "array", items: { type: "string" } } } },
              execute: async () => {
                reads++;
                return { content: "Team goals and owners for the next quarter." };
              },
            },
          ],
        },
      ],
      reply: (_, n) =>
        n === 1
          ? { chunks: [], toolUses: questionFirst ? [question, read] : [read, question] }
          : { chunks: ["The team goals are ready."] },
    });
    const deps = { db: f.db, pubsub: f.pubsub };
    await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "@dev find the goals and ask about the audience",
    });
    await drainOutbox(f.db, f.handlers);
    const [q] = await f.db.select().from(schema.agentQuestions);
    if (!q) throw new Error("Missing question");
    const current = async () => {
      const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, q.runId));
      return { status: row?.status, budget: (row?.transcript as Transcript | undefined)?.researchBudget };
    };
    const paused = await current();
    expect(paused.status).toBe("waiting_input");
    expect(paused.budget?.totalCalls).toBe(3);
    expect(paused.budget?.evidence[0]?.excerpt).toContain("Team goals");
    await answerQuestion(deps, f.owner.id, f.org.id, q.id, { choice: "Team" });
    await drainOutbox(f.db, f.handlers);
    const ended = await current();
    expect(ended.status).toBe("done");
    expect(ended.budget?.priorCalls).toBe(3);
    expect(ended.budget?.totalCalls).toBe(0);
    expect(ended.budget?.evidence).toEqual(paused.budget?.evidence);
    expect(reads).toBe(1);
  }, 30000);
}

// Retain coverage for the former exception list even when the ordinary verb rules suffice.
test("tools that save, deliver or control the run stay available in synthesis", () => {
  const names = `
    remember forget save_how_to update_memory propose_memory review_memory memory_review save_memory
    write_memory store_memory add_memory delete_memory consolidate_memory load_skill create_skill
    update_skill update_skill_from_source review_skill skill_review save_brand offer_install_skill
    propose_instruction_change edit_instructions create_artifact update_artifact create_document
    edit_document create_spreadsheet edit_spreadsheet create_presentation edit_presentation create_canvas
    edit_canvas upload_file export_file share_artifact show_block start_poll ask_choices create_wiki_page
    update_wiki_page create_issue update_issue write_file edit_file read_file list_files hand_off
    post_message send_dm post_update ask_user ask_agent tell_agent say_now react pass set_goal
    finish_stage update_widget finish_routine record_findings report work_in_background set_status
    set_reply_style withdraw_request follow_up cancel_follow_up find_tools tool_search tool_describe
    check_build task_status computer_status get_my_usage team_usage vault_list
  `
    .trim()
    .split(/\s+/);
  const state = noteResearchStep(undefined, 1, [call("article")], context, { maxCalls: 1 }).state;
  for (const name of names) {
    expect(classifyResearchTool(name)).toBeNull();
    expect(isBlockedInSynthesis(state, { name: "use_tool", input: { tool: name, arguments: {} } })).toBe(false);
  }
});

test("2fa8155e52: a turn counts the entire dispatched batch before entering synthesis", () => {
  const group = (n: number) => ({
    ...call(`Findings from collection ${n}`),
    input: { urls: Array(n).fill("a") },
  });
  const first = noteResearchStep(undefined, 1, [group(20), group(9)], context);
  expect(first.state.phase).toBe("warn");
  for (const n of [1, 2, 3, 19, 20, 21, 30]) {
    const next = noteResearchStep(first.state, 2, [group(n)], context);
    expect(next.action).toBe("synthesize");
    expect(next.reason).toBe("volume_limit");
    expect(next.state.totalCalls).toBe(29 + Math.min(n, 20));
    expect(next.state.byCategory.search).toBe(next.state.totalCalls);
    const blocked = noteResearchStep(next.state, 3, [{ ...group(n), blockedByBudget: true }], context);
    expect(blocked.state.totalCalls).toBe(next.state.totalCalls);
    expect(blocked.state.evidence).toEqual(next.state.evidence);
  }
});
