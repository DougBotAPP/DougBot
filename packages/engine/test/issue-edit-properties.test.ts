import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  createIssue,
  createIssueToolSource,
  getIssue,
  linkRunToIssue,
  listIssueActivity,
  listMembers,
  memberNames,
  openTasksBrief,
  redoAgentAction,
  setCriterion,
  undoAgentAction,
  updateIssue,
  ValidationError,
  type WorkActor,
} from "../src";
import { addMember, setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);
async function editor() {
  const f = await setup();
  const ctx = await runContext(f);
  const tools = await createIssueToolSource(f.artifactDeps).tools(ctx);
  const call = (name: string, input: Record<string, unknown>) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw Error(name);
    return tool.execute(input, ctx);
  };
  const person = { type: "person" as const, userId: f.owner.id };
  const make = (size = 0) =>
    createIssue({ db: f.db }, person, f.org.id, {
      title: "Report",
      criteria: Array.from({ length: size }, (_, i) => `Step ${i + 1}`),
    });
  const actions = (id: string) => f.db.select().from(schema.agentActions).where(eq(schema.agentActions.targetId, id));
  const read = (id: string) => getIssue(f.db, person, f.org.id, { id });
  return { ...f, person, make, call, actions, read };
}

test("a criteria edit checks each pending item once in request order and undo leaves later checks alone", async () => {
  const { db, person, owner, org, agent, make, call, actions, read } = await editor();
  for (const n of [1, 7, 48]) {
    const { id, criteria } = await make(n + 2);
    const check = (index: number) => setCriterion({ db }, person, org.id, id, criteria[index]?.id ?? "", true);
    await check(0);
    const order = Array.from({ length: n }, (_, i) => n + 1 - i);
    const apply = () => call("update_issue", { issue: id, done_criteria: [...order, 1, 2, 99] });
    const first = await countQueries(apply);
    expect(first.result.isError).toBeUndefined();
    expect((await read(id)).criteria.map((c) => c.doneBy ?? null)).toEqual([
      { type: "person", id: owner.id },
      ...order.map(() => ({ type: "agent" as const, id: agent.id })),
      null,
    ]);
    await apply();
    const log = (await listIssueActivity(db, person, org.id, id)).filter((e) => e.event === "criterion_checked");
    expect(log.map((e) => e.textParams?.text)).toEqual([1, ...order].map((i) => `Step ${i}`));
    const receipts = await actions(id);
    expect(receipts).toHaveLength(1);
    const receipt = receipts[0];
    if (!receipt) throw Error("missing action");
    expect(receipt.after).toMatchObject({ criteria: criteria.slice(1, -1).map((c) => ({ id: c.id, done: true })) });
    await check(n + 1);
    const undo = await countQueries(() => undoAgentAction({ db }, owner.id, org.id, receipt.id));
    expect((await read(id)).criteria.map((c) => c.done)).toEqual([true, ...order.map(() => false), true]);
    const redo = await countQueries(() => redoAgentAction({ db }, owner.id, org.id, receipt.id));
    expect((await read(id)).criteria.every((c) => c.done)).toBe(true);
    for (const sample of [first, undo, redo]) expect(sample.queries).toBeLessThan(60);
  }
});

test("parallel edits to different criteria commute", async () => {
  const { db, person, org, make, read } = await editor();
  const { id, criteria } = await make(8);
  await Promise.all(criteria.map((c) => setCriterion({ db }, person, org.id, id, c.id, true)));
  expect((await read(id)).criteria.filter((c) => c.done)).toHaveLength(criteria.length);
});

test("83ee5be47a, edc3da1c25: handing work over never hides another status or starts an agent", async () => {
  const { db, org, make, call, actions, read } = await editor();
  await db.insert(schema.agents).values({ orgId: org.id, name: "Other", handle: "other", model: "fixture" });
  for (const status of ["todo", "in_progress", "in_review", "done", "canceled"] as const) {
    const { id } = await make();
    const send = () => call("update_issue", { issue: id, status, assignees: ["@Other", "other"] });
    const output = await send();
    expect(output.content).toContain("Assigning doesn't tell @other or start its work");
    expect((await send()).content).not.toContain("tell_agent");
    expect((await read(id)).status).toBe(status);
    expect((await actions(id)).map((a) => a.kind)).toEqual([
      ["todo", "in_progress"].includes(status) ? "issue.assigned" : "issue.updated",
    ]);
    expect(
      await db
        .select()
        .from(schema.agentRuns)
        .where(eq(schema.agentRuns.agentId, (await read(id)).assignees[0]?.id ?? "")),
    ).toHaveLength(0);
  }
});

test("64bfcdc11d: agent UUIDs ignore case, people keep case and labels cannot cross actor types", async () => {
  const { db, org, agent, person, make, call, read } = await editor();
  await db.insert(schema.users).values({ id: agent.id, name: "Alex", email: "alex@example.com" });
  await db
    .insert(schema.organizationMembers)
    .values({ userId: agent.id, orgId: org.id, role: "member", handle: "alex" });
  const a: WorkActor = { type: "agent", id: agent.id },
    p: WorkActor = { type: "person", id: agent.id };
  for (const list of [
    [a, p],
    [p, a],
  ]) {
    const { id } = await make();
    await updateIssue({ db }, person, org.id, id, { assignees: [...list, { ...a, id: a.id.toUpperCase() }] });
    expect((await read(id)).assignees).toEqual(list);
    const out = await call("list_issues", {});
    expect(out.content).toContain(list.map((x) => (x.type === "person" ? "Alex (@alex)" : "@dev (you)")).join(", "));
  }
});

test("person names, emails and handles resolve together with the first ambiguous or unknown reference reported", async () => {
  const { db, org, make, call, read } = await editor();
  const people = await Promise.all(Array.from({ length: 18 }, (_, i) => addMember(db, org.id, "member", `Member${i}`)));
  const { id } = await make();
  const refs = people.map((p, i) => [p.name.toUpperCase(), p.email, `@member${i}`][i % 3]);
  const update = (assignees: unknown[]) => call("update_issue", { issue: id, assignees });
  const result = await update([...refs, "me", "@dev"]);
  expect(result.isError).toBeUndefined();
  const before = (await read(id)).assignees;
  expect(before.slice(0, -1).map((a) => a.id)).toEqual(people.map((p) => p.id));
  const repeated = await countQueries(() => update([...refs, "me"]));
  expect(repeated.result.content).toContain("@dev (you)");
  await addMember(db, org.id, "member", "Ambiguous");
  await addMember(db, org.id, "member", "Ambiguous");
  for (const bad of [
    ["missing", "Ambiguous"],
    ["Ambiguous", "missing"],
  ]) {
    const failed = await update([...refs, ...bad]);
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain(bad[0] === "missing" ? "Nobody called" : "matches more than one person");
    expect((await read(id)).assignees).toEqual(before);
  }
  expect(repeated.queries).toBeLessThan(60);
});

test("invalid calendar days never reach the database and valid leap days round trip", async () => {
  const { db, person, org, make, read } = await editor();
  const { id } = await make();
  for (const year of [1900, 2000, 2023, 2024, 2100]) {
    for (const month of [2, 4, 12]) {
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const write = (day: number) =>
        updateIssue({ db }, person, org.id, id, { dueDate: `${year}-${String(month).padStart(2, "0")}-${day}` });
      const valid = await write(last);
      await expect(write(last + 1)).rejects.toBeInstanceOf(ValidationError);
      expect((await read(id)).dueDate).toBe(valid.dueDate);
    }
  }
});

test("c4e4fc92ca: an agent run can start just one of its work threads and the brief keeps its other open tasks", async () => {
  const f = await editor();
  const { db, person, org, agent, general, make, read } = f;
  const tasks = [];
  for (const status of ["todo", "todo", "in_review", "done", "canceled"] as const) {
    const task = await make();
    tasks.push(
      await updateIssue({ db }, person, org.id, task.id, { status, assignees: [{ type: "agent", id: agent.id }] }),
    );
  }
  const ctx = await runContext(f);
  const run = { id: ctx.runId, agentId: agent.id, orgId: org.id };
  for (const task of tasks) await linkRunToIssue({ db }, run, task.id);
  const [row] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
  expect(row?.issueId).toBe(tasks[0]?.id ?? null);
  const brief = await openTasksBrief(db, org.id, agent.id, general.id, true);
  for (const [i, t] of tasks.entries()) {
    expect((await read(t.id)).status).toBe(i === 0 ? "in_progress" : t.status);
    expect(brief?.includes(`#${t.number} `)).toBe(i < 3);
  }
});

test("reordering assignments preserves the original rows and their individual plans", async () => {
  const { db, org, owner, agent, person, make } = await editor();
  const { id } = await make();
  const a: WorkActor = { type: "agent", id: agent.id },
    p: WorkActor = { type: "person", id: owner.id };
  const table = schema.issueAssignees;
  const rows = () => db.select().from(table).where(eq(table.issueId, id)).orderBy(table.assigneeType);
  await updateIssue({ db }, person, org.id, id, { assignees: [a, p] });
  await db
    .update(table)
    .set({ planDay: "2027-01-03", planMinutes: 35, planAt: new Date("2027-01-03T08:30:00Z") })
    .where(eq(table.assigneeType, "person"));
  const initial = await rows();
  for (const assignees of [
    [p, a],
    [a, p],
    [p, a],
  ]) {
    await updateIssue({ db }, person, org.id, id, { assignees });
    expect(await rows()).toEqual(
      initial.map((r) => ({ ...r, position: assignees.findIndex((x) => x.type === r.assigneeType) })),
    );
  }
});

test("competing task threads start exactly the task their shared run claims, even on retries", async () => {
  const f = await editor();
  const { db, person, org, agent, make, read } = f;
  for (const n of [2, 4]) {
    const run = { id: (await runContext(f)).runId, agentId: agent.id, orgId: org.id };
    const ids: string[] = [];
    while (ids.length < n) {
      const { id } = await make();
      await updateIssue({ db }, person, org.id, id, { assignees: [{ type: "agent", id: agent.id }] });
      ids.push(id);
    }
    await Promise.all([...ids, ...ids.slice().reverse()].map((id) => linkRunToIssue({ db }, run, id)));
    const [row] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(ids).toContain(row?.issueId ?? "");
    for (const id of ids) {
      const won = row?.issueId === id;
      expect((await read(id)).status).toBe(won ? "in_progress" : "todo");
      expect((await listIssueActivity(db, person, org.id, id)).filter((e) => e.auto)).toHaveLength(Number(won));
    }
  }
});

test("a conflicting criterion prevents the entire undo or redo, including unrelated fields", async () => {
  const { db, person, owner, org, make, call, actions, read } = await editor();
  for (const redo of [false, true]) {
    const { id, criteria } = await make(4);
    await call("update_issue", { issue: id, done_criteria: [1, 2, 3], title: "Revised" });
    const [receipt] = await actions(id);
    if (!receipt) throw Error("missing action");
    if (redo) await undoAgentAction({ db }, owner.id, org.id, receipt.id);
    const toggle = redo ? redoAgentAction : undoAgentAction;
    for (const c of criteria.slice(0, 3)) {
      await setCriterion({ db }, person, org.id, id, c.id, redo);
      const before = await read(id);
      await expect(toggle({ db }, owner.id, org.id, receipt.id)).rejects.toMatchObject({
        code: "action.changed_since",
      });
      expect(await read(id)).toEqual(before);
      await setCriterion({ db }, person, org.id, id, c.id, !redo);
    }
    await toggle({ db }, owner.id, org.id, receipt.id);
    const result = await read(id);
    expect(result.title).toBe(redo ? "Revised" : "Report");
    expect(result.criteria.map((c) => c.done)).toEqual([redo, redo, redo, false]);
  }
});

test("f66ed63b83, 64bfcdc11d: aliases, Unicode case and overlapping fields preserve the first ambiguous reference", async () => {
  const { org, db, agent, make, call, read } = await editor();
  await db
    .update(schema.agents)
    .set({ previousHandles: ["prior"] })
    .where(eq(schema.agents.id, agent.id));
  const people = await Promise.all(
    ["İpek", "ΔΗΜΟΣ", "Kate", "Nguyễn", "李梅", "prior"].map((n) => addMember(db, org.id, "member", n)),
  );
  const issue = await make();
  const assign = (assignees: string[]) => call("update_issue", { issue: issue.id, assignees });
  for (const [i, p] of people.slice(0, -1).entries()) {
    const out = await assign(["@PRIOR", p.name.toLowerCase(), p.email.toLowerCase()]);
    expect(out.isError).toBeFalsy();
    expect((await read(issue.id)).assignees).toEqual([
      { type: "agent", id: agent.id },
      { type: "person", id: p.id },
    ]);
    if (i === 2) {
      const both = await addMember(db, org.id, "member", "Kate");
      const collision = await assign(["KATE", "unknown"]);
      expect(collision.content).toContain("more than one person");
      await db.update(schema.users).set({ deletionDueAt: new Date() }).where(eq(schema.users.id, both.id));
      expect((await assign(["KATE"])).isError).toBeFalsy();
      expect((await read(issue.id)).assignees).toEqual([{ type: "person", id: p.id }]);
    }
  }
});

test("82a4e39903: filtering the roster cannot hide a JS match, including newly assigned handles", async () => {
  const { org, db } = await setup();
  const values = ["ASCII", "Əli", "K", "ὈΔΥΣΣΕΎΣ", "İş", "Ümit", "Ab,D", "A{B}", "Pro\\o", 'B"b', "𐐀𐐁", "漢字"];
  const people = await Promise.all(values.map((v) => addMember(db, org.id, "member", v)));
  await db.insert(schema.users).values(
    Array.from({ length: 80 }, (_, i) => ({
      id: `else${i}`,
      name: `Extra${i}`,
      email: `extra${i}@example.com`,
    })),
  );
  await db.insert(schema.organizationMembers).values(
    Array.from({ length: 80 }, (_, i) => ({
      orgId: org.id,
      role: "member" as const,
      userId: `else${i}`,
      handle: `extra${i}`,
    })),
  );
  const find = (names: Set<string>) => memberNames(db, org.id, { names });
  const initial = await find(new Set(["ascii"]));
  expect(initial.find((m) => m.handle === "ascii")?.userId).toBe(people[0]?.id);
  const all = await listMembers(db, org.id);
  for (const names of [values, people.map((p) => p.email), ["extra39", "ana", "k"], ["unknown"], []]) {
    const keys = new Set(names.map((s) => s.toLowerCase()));
    const matches = (members: Awaited<ReturnType<typeof memberNames>>) =>
      members
        .filter((m) => [m.handle, m.name, m.email].some((s) => s && keys.has(s.toLowerCase())))
        .map((m) => m.userId)
        .sort();
    const candidates = await find(keys);
    expect(matches(candidates)).toEqual(matches(all));
    expect(candidates.length).toBeLessThan(20);
  }
});
