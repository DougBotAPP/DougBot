import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  type Brain,
  type BrainTurn,
  CONTEXT_UPDATE_HEAD,
  createJobHandlers,
  drainOutbox,
  insertContextItem,
  recordTeamAction,
} from "../src";
import { cliAgent, post, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * Provider coverage (docs/adr/doug-0068-agent-as-cli-session.md §11): the binding, the context update and the work log
 * are the engine's, so a CLI session on Codex or an ACP CLI gets them as Claude Code does.
 */

let f: Fixture;
afterEach(() => f?.close());

for (const kind of ["codex", "opencode"] as const) {
  test(`${kind}: one bound session, its system text kept, the change in the turn, its turns logged`, async () => {
    f = await setup({ skillTools: true });
    await cliAgent(f, { brain: kind });
    const [skill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "weekly-check",
        name: "weekly-check",
        description: "Run the weekly check.",
        body: "1. Inspect metrics.",
        source: "custom",
      } as never)
      .returning();
    await f.db.insert(schema.agentSkills).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      skillId: skill?.id as string,
      enabled: true,
    });
    const seen: (BrainTurn & { thisTurn?: string })[] = [];
    const brain: Brain = {
      kind,
      async *run(turn) {
        seen.push({ ...(turn as BrainTurn & { thisTurn?: string }) });
        yield { type: "usage", input: 40, output: 5, source: "plan" };
        yield { type: "done", text: "ok" };
      },
    };
    const exec = { version: "1.0.0", loggedIn: true };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { [kind]: () => brain },
      machines: {
        status: async (id) =>
          statusOf(id, {
            protocol: 68,
            os: "linux",
            executors: { codex: exec, opencode: exec, detectedAt: new Date().toISOString() },
          }),
      },
    });
    const question = await post(f, "@dev oi");
    await drainOutbox(f.db, handlers);
    const orgId = f.org.id;
    await insertContextItem(f.db, {
      orgId,
      kind: "decision",
      scopeType: "org",
      content: "Contrato PO-5801 requer duas assinaturas.",
    });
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
    await post(f, "@dev Quem assina PO-5801?", question.id);
    await drainOutbox(f.db, handlers);
    await f.db
      .update(schema.agents)
      .set({ instructions: "Sempre em tópicos." })
      .where(eq(schema.agents.id, f.agent.id));
    await post(f, "@dev e agora", question.id);
    await drainOutbox(f.db, handlers);

    expect(seen).toHaveLength(3);
    // Non-Claude-Code CLIs do not mount native plugin skill dirs, so # Available skills stays in their system prompt.
    expect(seen[0]?.system).toContain("# Available skills");
    expect(seen[0]?.system).toContain("weekly-check");
    // No context search tool in this fixture. Shared decisions still arrive, activity stays out.
    expect(seen[1]?.session?.resume).toBe(true);
    expect(seen[1]?.thisTurn).toContain("duas assinaturas");
    expect(seen[1]?.thisTurn).not.toContain("entregue ontem");
    expect(seen[1]?.system).not.toContain("duas assinaturas");
    expect(seen[2]?.session).toMatchObject({ id: seen[1]?.session?.id, resume: true });
    expect(seen[2]?.system).toBe(seen[1]?.system ?? "");
    expect(seen[2]?.thisTurn).toContain(CONTEXT_UPDATE_HEAD);
    expect(seen[2]?.cliSession).toBe(true);
    const bindings = await f.db.select().from(schema.agentCliSessions);
    expect(bindings.every((b) => b.brain === kind)).toBe(true);
    expect((await f.db.select().from(schema.agentWorkEvents)).some((e) => e.type === "turn_done")).toBe(true);
  });
}
