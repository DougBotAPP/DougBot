import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { addRunStep, askAgentToImplement, createIssue, getIssue, grantScopes, listIssues } from "../src";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);

// b6b9b68e71, bafb471585. Tool and approval IDs belong to one run, even on a page of tasks.
for (const shared of ["tool", "request", "both"]) {
  test(`task lists agree with individual steps when runs reuse ${shared} IDs`, async () => {
    const f = await setup({ issueTools: true });
    const { db, org, owner, agent } = f;
    const person = { type: "person" as const, userId: owner.id };
    await grantScopes(
      db,
      org.id,
      agent.id,
      ["issues:read", "issues:write"].map((scope) => ({ scope, connectionId: null })),
    );
    const singles = [];
    for (const [i, decision] of ["deny", "allow", "pending"].entries()) {
      const { id } = await createIssue(f, person, org.id, { title: `Review ${i}` });
      await askAgentToImplement(f, owner.id, org.id, id, agent.id);
      const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.issueId, id));
      if (!run) throw Error("missing run");
      const check = async (index: number, input: Record<string, unknown>, answer: Record<string, unknown>) => {
        const call = { name: "permission_prompt", toolUseId: `${shared === "request" ? i : "same"}:${index}` };
        await addRunStep(db, run, "tool_call", { ...call, input });
        await addRunStep(db, run, "tool_result", { ...call, isError: false, content: JSON.stringify(answer) });
      };
      const request_id = shared === "tool" ? id : "same";
      const pending = { status: "pending", request_id };
      const detail = `Check task ${i}`;
      for (let j = 0; j <= i; j++)
        await check(j, { tool_name: "Bash", input: { command: "npm test", description: detail } }, pending);
      await check(4, { request_id }, decision === "pending" ? pending : { behavior: decision });
      const single = await getIssue(db, person, org.id, { id });
      const outcome = decision === "pending" ? "waiting" : decision === "deny" ? "refused" : null;
      expect(single.work?.steps.map((s) => [s.detail, s.outcome ?? null])).toEqual(
        Array(i + 1).fill([detail, outcome]),
      );
      singles.push(single);
    }
    const page = await listIssues(db, person, org.id);
    for (const single of singles)
      expect(page.find((row) => row.id === single.id)?.work?.steps).toEqual(single.work?.steps);
  });
}
