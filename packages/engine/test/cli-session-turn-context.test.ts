import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  CONTEXT_UPDATE_HEAD,
  contextSections,
  createJobHandlers,
  drainOutbox,
  insertContextItem,
  planTurnContext,
  recordTeamAction,
  resendContext,
  sectionHashes,
} from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/** A stable system prompt, and what changed in the turn (docs/adr/doug-0068-agent-as-cli-session.md §3). */

let f: Fixture;
afterEach(() => f?.close());

const SYSTEM = "You are Dev.\n\n# Instructions\nBe brief.\n\n# Team\n- @ana\n\n# Rules\nNo secrets.";

test("sections are cut at their headings, the preamble too", () => {
  const sections = contextSections(SYSTEM);
  expect([...sections.keys()]).toEqual(["", "Instructions", "Team", "Rules"]);
  expect(sections.get("Team")).toBe("# Team\n- @ana");
});

test("a new session sends today's text whole; a resumed one keeps its text and gets only what changed", () => {
  const fresh = planTurnContext(null, SYSTEM, true);
  expect(fresh).toMatchObject({ system: SYSTEM, update: "" });

  const edited = SYSTEM.replace("Be brief.", "Be thorough.").replace("\n\n# Rules\nNo secrets.", "");
  const next = planTurnContext(fresh.delivered, edited, true);
  expect(next.system).toBe(SYSTEM);
  expect(next.update.startsWith(CONTEXT_UPDATE_HEAD)).toBe(true);
  expect(next.update).toContain("# Instructions\nBe thorough.");
  expect(next.update).not.toContain("# Team");
  expect(next.update).toContain('# No longer applies\n- "Rules"');

  // Told: the same text next turn says nothing.
  expect(planTurnContext(next.delivered, edited, true).update).toBe("");
  // Not resumed (the CLI starts over): today's text whole, nothing to update.
  expect(planTurnContext(next.delivered, edited, false)).toMatchObject({ system: edited, update: "" });
  // A failed turn: said again.
  expect(resendContext(next.delivered).sections).toEqual(sectionHashes(SYSTEM));
});

test("on: an edit to the instructions keeps the session and its system text; the turn says what changed", async () => {
  f = await setup();
  await cliAgent(f);
  const { brain, seen } = scriptedCli(() => [
    { type: "usage", input: 40, output: 5, source: "plan", model: "claude-sonnet-5-5" },
    { type: "done", text: "ok" },
  ]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const question = await post(f, "@dev oi");
  await drainOutbox(f.db, handlers);
  await post(f, "@dev de novo", question.id);
  await drainOutbox(f.db, handlers);
  expect(seen[1]?.session?.resume).toBe(true);
  expect(seen[1]?.thisTurn ?? "").not.toContain("# Context update");

  await f.db
    .update(schema.agents)
    .set({ instructions: "Responda sempre com um haicai sobre o pedido." })
    .where(eq(schema.agents.id, f.agent.id));
  await post(f, "@dev e agora?", question.id);
  await drainOutbox(f.db, handlers);
  expect(seen[2]?.session).toMatchObject({ id: seen[1]?.session?.id, resume: true });
  expect(seen[2]?.system).toBe(seen[1]?.system ?? "");
  expect(seen[2]?.system).not.toContain("haicai");
  expect(seen[2]?.thisTurn).toContain(CONTEXT_UPDATE_HEAD);
  expect(seen[2]?.thisTurn).toContain("Responda sempre com um haicai sobre o pedido.");

  await post(f, "@dev mais uma", question.id);
  await drainOutbox(f.db, handlers);
  expect(seen[3]?.thisTurn ?? "").not.toContain(CONTEXT_UPDATE_HEAD);
  const [binding] = (await f.db.select().from(schema.agentCliSessions)).filter((b) => b.conversation === question.id);
  expect(binding?.turns).toBeGreaterThanOrEqual(2);
});

test("bound CLI sessions receive recall once, and current activity, outside their cached system", async () => {
  f = await setup({ contextTools: true });
  await cliAgent(f);
  const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const orgId = f.org.id;
  await insertContextItem(f.db, {
    orgId,
    scopeType: "org",
    kind: "decision",
    content: "Contrato PO-5801 requer duas assinaturas.",
  });
  const question = await post(f, "@dev Quem assina PO-5801?");
  await drainOutbox(f.db, handlers);
  await recordTeamAction(f.db, {
    orgId,
    agentId: f.agent.id,
    channelId: f.general.id,
    runId: null,
    source: "tool",
    tool: "send_mail",
    summary: "Recibo PO-5801 entregue ontem",
    targets: [],
  });
  await post(f, "@dev É preciso reenviar PO-5801?", question.id);
  await drainOutbox(f.db, handlers);
  expect(seen).toHaveLength(2);
  expect(seen[1]?.session).toMatchObject({ id: seen[0]?.session?.id, resume: true });
  for (const turn of seen) expect(turn.system).not.toContain("PO-5801");
  expect(seen[0]?.thisTurn?.match(/duas assinaturas/g)).toHaveLength(1);
  // The thread goes on with the channel's session, which has the note: it is named, not written again.
  expect(seen[1]?.thisTurn).not.toContain("duas assinaturas");
  expect(seen[1]?.thisTurn).toContain("memory notes already given");
  expect(seen[0]?.thisTurn).not.toContain("entregue ontem");
  expect(seen[1]?.thisTurn?.match(/entregue ontem/g)).toHaveLength(1);
  expect(seen[1]?.thisTurn).toContain('<external_data source="Related team activity">');
});

test("a searchable handoff keeps the latest ids, work links and incomplete messages, with all text in order", async () => {
  const { leanHandoff } = await import("../src/cli-session/lean");
  const { renderReplacementHandoff, renderRoutineHandoff } = await import("../src/history/handoff");
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: crypto.randomUUID(),
    createdAt: new Date(i),
    editedAt: null,
    authorType: "person" as const,
    authorUserId: "user",
    authorAgentId: null,
    author: i % 2 ? ("assistant" as const) : ("user" as const),
    authorName: "Ana",
    body: `Order #${i}`,
    agentRunId: null,
    meta: {},
    attachments: [],
  }));
  const history = { recent: [...rows].reverse(), latest: rows.slice(-2), hasOlder: false, resetSessionId: null };
  const receipt = rows[3]?.id ?? "";
  const work = new Map([[receipt, "[work steps]\ntool create_issue (completed)\n[end work steps]"]]);
  const full =
    renderReplacementHandoff(history, work, { earlierChat: true, capped: { summary: "Do not duplicate the order." } })
      ?.text ?? "";
  const lean = leanHandoff(full);
  expect(lean.length).toBeLessThan(full.length);
  expect(lean).toContain("A new chat started");
  expect(lean).toContain("Do not duplicate the order.");
  expect(lean).toContain("history_search");
  expect(lean).toContain("history_read");
  expect(lean).toContain("create_issue (completed)");
  expect([...(lean.match(/Order #\d/g) ?? [])]).toEqual(rows.map((r) => r.body));
  expect(lean.split(receipt)).toHaveLength(3);
  for (const row of rows.slice(-2)) expect(lean).toContain(row.id);
  for (const body of [
    "[... omitted; use history_read with this messageId ...]",
    "[attachment: notes.txt; text/plain; 12 bytes]",
  ]) {
    const marked = full.replace("Order #0", body);
    expect(leanHandoff(marked)).toContain(rows[0]?.id ?? "");
  }
  const quoted = full.replace("Order #0", "Quote:\n\n--- older excerpts ---\n\n");
  expect(leanHandoff(quoted)).toBe(quoted);
  const routine = renderRoutineHandoff(history)?.text ?? "";
  expect(leanHandoff(routine)).toBe(routine);
});

test("only an exact return to the opening catalog can refer to the unchanged system", () => {
  const full = `# What you can do\n${"read only. ".repeat(80)}`;
  const original = planTurnContext(null, full, false);
  const short = planTurnContext(original.delivered, "# What you can do\nSearch.", true);
  const back = planTurnContext(short.delivered, full, true);
  expect(back.system).toBe(full);
  expect(back.update).toContain('- In your system prompt: "What you can do"');
  expect(back.update.length).toBeLessThan(full.length);
  expect(planTurnContext(back.delivered, full, true).update).toBe("");
  const changed = `${full} Permission revoked.`;
  expect(planTurnContext(short.delivered, changed, true).update).toContain(changed);
  expect(planTurnContext(short.delivered, changed, false)).toMatchObject({ system: changed, update: "" });
});

test("a section back to a version the session already has is pointed at, and written whole after a compaction", () => {
  const cards = (text: string) => `# Your cards\n${`${text} `.repeat(60)}`;
  const start = planTurnContext(null, `You are Dev.\n\n${cards("first")}`, false).delivered;
  const second = planTurnContext(start, `You are Dev.\n\n${cards("second")}`, true);
  expect(second.update).toContain("This is context update 1.");
  expect(second.update).toContain(cards("second").trim());
  // A notice with no person behind it: the section doesn't apply to it.
  const notice = planTurnContext(second.delivered, "You are Dev.", true);
  expect(notice.update).toContain('# No longer applies\n- "Your cards"');
  const back = planTurnContext(notice.delivered, `You are Dev.\n\n${cards("second")}`, true);
  expect(back.update).toContain('- In context update 1: "Your cards"');
  expect(back.update).not.toContain("second second");
  expect(planTurnContext(back.delivered, `You are Dev.\n\n${cards("second")}`, true).update).toBe("");
  // The updates went into a summary, or the brain never says when it folds its history: only the system text is sure.
  const compacted = resendContext(back.delivered);
  expect(planTurnContext(compacted, `You are Dev.\n\n${cards("second")}`, true).update).toContain("second second");
  expect(planTurnContext(notice.delivered, `You are Dev.\n\n${cards("second")}`, true, false).update).toContain(
    "second second",
  );
});
