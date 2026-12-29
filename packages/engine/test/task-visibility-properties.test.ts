import { afterEach, expect, test } from "bun:test";
import { channelTopic, orgTopic, userTopic } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  clearStalled,
  createChannel,
  createIssue,
  createOrganization,
  deleteIssue,
  getIssueDetail,
  listIssues,
  NotFoundError,
  openPersonAgentDm,
  openTaskConversation,
  setIssueAudience,
} from "../src";
import { nameableIn } from "../src/issues";
import { addMember, type Fixture, setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);

const agentAt = (f: Fixture, channelId: string, runId?: string) => ({
  type: "agent" as const,
  agentId: f.agent.id,
  channelId,
  runId,
});
const person = (userId: string) => ({ type: "person" as const, userId });
const task = (f: Fixture, number: number) => ({
  orgId: f.org.id,
  number,
  title: `Task ${number}`,
  createdByType: "person",
  createdById: f.owner.id,
  updatedAt: new Date(1900000000000 + number),
});

// b1e6bbed96, 80e5f9ba84. The limit counts visible results, including with a search or parent filter.
test("newer private tasks cannot consume the agent's page", async () => {
  const f = await setup();
  const actor = agentAt(f, f.general.id);
  const parent = await createIssue({ db: f.db }, person(f.owner.id), f.org.id, { title: "Plan" });
  const visible = [2, 4, 6, 8];
  await f.db.insert(schema.issues).values(
    Array.from({ length: 42 }, (_, i) => ({
      ...task(f, i + 2),
      parentIssueId: parent.id,
      restricted: !visible.includes(i + 2),
      audienceUserIds: visible.includes(i + 2) ? [] : [f.owner.id],
    })),
  );
  for (const limit of [30, 1, 2, 4, 500])
    for (const filter of [{ q: "Task" }, { parentIssueId: parent.id }]) {
      const list = await listIssues(f.db, actor, f.org.id, { ...filter, limit });
      expect(list.map((t) => t.number)).toEqual([...visible].reverse().slice(0, limit));
    }
});

// f22a5ac243, a689a49523, 91681cec6e. Assignment alone is insufficient in a DM.
// Each combination is projected through a list and a detail read from four conversations.
test("each task uses its own assignment, audience and conversation when read together", async () => {
  const f = await setup();
  const {
    db,
    owner,
    agent,
    org: { id: orgId },
  } = f;
  const reader = await addMember(db, orgId, "member", "reader");
  const outside = await addMember(db, orgId, "member", "outside");
  const dm = await openPersonAgentDm(db, orgId, reader.id, agent.id);
  const secret = await createChannel(db, owner.id, orgId, { name: "secret", visibility: "private" });
  await addChannelMember(db, owner.id, orgId, secret.id, { userId: reader.id });
  await addChannelMember(db, owner.id, orgId, secret.id, { agentId: agent.id });
  const parent = await createIssue({ db }, person(owner.id), orgId, { title: "Plan" });
  const sibling = await createIssue({ db }, person(owner.id), orgId, { title: "Sibling", channelId: secret.id });
  const room = await openTaskConversation(db, person(owner.id), orgId, sibling.id);
  const scopes = [
    {},
    { channelId: secret.id },
    { channelId: dm.id },
    { restricted: true, audienceUserIds: [reader.id] },
    { restricted: true, audienceUserIds: [outside.id] },
  ];
  const rows = await db
    .insert(schema.issues)
    .values(
      scopes.flatMap((scope, i) =>
        [0, 1, 2].map((a) => ({ ...task(f, 3 + i * 3 + a), ...scope, parentIssueId: parent.id })),
      ),
    )
    .returning();
  await db.insert(schema.issueAssignees).values(
    rows
      .filter((r) => r.number % 3 !== 0)
      .map((r) => ({
        orgId,
        issueId: r.id,
        assigneeType: r.number % 3 === 1 ? "agent" : "person",
        assigneeId: r.number % 3 === 1 ? agent.id : reader.id,
      })),
  );
  for (const [actor, always, assigned] of [
    [agentAt(f, f.general.id), [0], []],
    [agentAt(f, secret.id), [0, 1], []],
    [agentAt(f, room.channelId), [0, 1], []],
    [agentAt(f, dm.id), [0, 2], [1, 3]],
    [person(reader.id), [0, 1, 2, 3], []],
    [person(outside.id), [0, 4], []],
    [person(owner.id), [0, 1, 2, 3, 4], []],
  ] as const) {
    const wanted = rows
      .filter((r) => {
        const scope = Math.floor((r.number - 3) / 3);
        return always.some((i) => i === scope) || (assigned.some((i) => i === scope) && r.number % 3 === 1);
      })
      .map((r) => r.number)
      .sort((a, b) => a - b);
    const list = await listIssues(db, actor, orgId, { parentIssueId: parent.id });
    const detail = await getIssueDetail(db, actor, orgId, { id: parent.id });
    expect(list.map((t) => t.number)).toStrictEqual([...wanted].reverse());
    expect(detail.subIssues.map((t) => t.number)).toStrictEqual(wanted);
    for (const child of detail.subIssues)
      expect(list.find((t) => t.id === child.id)?.assignees).toEqual(child.assignees);
  }
  await db.delete(schema.channelMembers).where(eq(schema.channelMembers.channelId, secret.id));
  expect((await listIssues(db, agentAt(f, room.channelId), orgId)).map((t) => t.number).sort((a, b) => a - b)).toEqual([
    1, 2, 3, 4, 5,
  ]);
});

// fa74c3723d. Being able to open an issue for the requester does not make it safe to name in the room.
test("an agent can open a requester's task but may list it only where all readers see it", async () => {
  const f = await setup();
  const {
    db,
    org: { id: orgId },
    owner,
    agent,
  } = f;
  const { runId } = await runContext(f);
  const guest = await addMember(db, orgId, "member", "guest");
  const dm = await openPersonAgentDm(db, orgId, owner.id, agent.id);
  const secret = await createChannel(db, owner.id, orgId, { name: "private", visibility: "private" });
  await addChannelMember(db, owner.id, orgId, secret.id, { userId: guest.id });
  const parent = await createIssue({ db }, person(owner.id), orgId, { title: "Plan" });
  const [limited] = await db
    .insert(schema.issues)
    .values({ ...task(f, 2), restricted: true, audienceUserIds: [owner.id], parentIssueId: parent.id })
    .returning();
  if (!limited) throw Error("missing task");
  for (const [channelId, shared] of [
    [f.general.id, false],
    [secret.id, false],
    [dm.id, true],
  ] as const) {
    await db.update(schema.agentRuns).set({ channelId }).where(eq(schema.agentRuns.id, runId));
    const actor = agentAt(f, channelId, runId);
    const view = await getIssueDetail(db, actor, orgId, { id: limited.id });
    expect(await nameableIn(db, channelId, view)).toBe(shared);
    expect((await getIssueDetail(db, actor, orgId, { id: parent.id })).subIssues.map((t) => t.id)).toEqual([
      limited.id,
    ]);
    expect((await listIssues(db, actor, orgId, { parentIssueId: parent.id })).map((t) => t.id)).toEqual(
      shared ? [limited.id] : [],
    );
    await expect(getIssueDetail(db, agentAt(f, channelId), orgId, { number: 2 })).rejects.toBeInstanceOf(NotFoundError);
  }
});

// 9a4bf3232f. Per-page reads stay bounded even when every row needs a permission check.
for (const mode of ["list", "detail", "person"] as const)
  test(`task visibility reads are independent of page width for ${mode}`, async () => {
    const f = await setup();
    const {
      db,
      owner,
      org: { id: orgId },
    } = f;
    const reader = await addMember(db, orgId, "member", "reader");
    const actor = mode === "person" ? person(reader.id) : agentAt(f, f.general.id);
    const parent = await createIssue({ db }, person(owner.id), orgId, { title: "Plan" });
    const secret = await createChannel(db, owner.id, orgId, { name: "private", visibility: "private" });
    const measure = async () =>
      countQueries(async () =>
        mode === "list"
          ? (await listIssues(db, actor, orgId, { parentIssueId: parent.id, limit: 500 })).length
          : (await getIssueDetail(db, actor, orgId, { id: parent.id })).subIssues.length,
      );
    const batch = (start: number, length: number) =>
      db.insert(schema.issues).values(
        Array.from({ length }, (_, i) => ({
          ...task(f, start + i),
          parentIssueId: parent.id,
          ...(i % 2 ? { channelId: secret.id } : { restricted: true, audienceUserIds: [owner.id] }),
        })),
      );
    await batch(2, 2);
    const few = await measure();
    await batch(4, 98);
    const many = await measure();
    expect(few.result).toBe(0);
    expect(many.result).toBe(0);
    expect(many.queries).toBeLessThanOrEqual(few.queries + 1);
  });

test("foreign channel ids confer no access through a public channel or a private membership", async () => {
  const f = await setup();
  const {
    db,
    owner,
    org: { id: orgId },
  } = f;
  const reader = await addMember(db, orgId, "member", "guest");
  const { organization: other, general } = await createOrganization(db, reader.id, { name: "Elsewhere" });
  const locked = await createChannel(db, reader.id, other.id, { name: "private", visibility: "private" });
  const parent = await createIssue({ db }, person(owner.id), orgId, { title: "Plan" });
  await db
    .insert(schema.issues)
    .values([general, locked].map((c, i) => ({ ...task(f, i + 2), channelId: c.id, parentIssueId: parent.id })));
  const actor = person(reader.id);
  expect((await listIssues(db, actor, orgId)).map((t) => t.number)).toEqual([1]);
  expect((await getIssueDetail(db, actor, orgId, { id: parent.id })).subIssues).toEqual([]);
  for (const number of [2, 3])
    await expect(getIssueDetail(db, actor, orgId, { number })).rejects.toBeInstanceOf(NotFoundError);
});

// 57c323555c, 5e1cf0984f. Only a public channel in the task's own workspace makes a broadcast.
test("a task event cannot follow a missing or foreign channel", async () => {
  const f = await setup();
  const {
    db,
    owner,
    pubsub,
    org: { id: orgId },
  } = f;
  const { organization: other, general } = await createOrganization(db, owner.id, { name: "Other" });
  const locked = await createChannel(db, owner.id, other.id, { name: "locked", visibility: "private" });
  const heard: string[] = [];
  for (const [label, topic] of [
    ["admin", userTopic(orgId, owner.id)],
    ["org", orgTopic(orgId)],
    ["foreign", channelTopic(locked.id)],
  ] as const)
    pubsub.subscribe(topic, () => heard.push(label));
  for (const [i, channelId] of [f.general.id, general.id, locked.id, crypto.randomUUID()].entries()) {
    const [item] = await db
      .insert(schema.issues)
      .values({ ...task(f, i + 1), channelId })
      .returning();
    if (!item) throw Error("missing task");
    heard.length = 0;
    await clearStalled({ db, pubsub }, owner.id, orgId, [item.id], true);
    expect(heard).toEqual([i === 0 ? "org" : "admin"]);
  }
});

test("an audience change stops at workspace boundaries and never revisits the root", async () => {
  const f = await setup();
  const {
    db,
    owner,
    org: { id: orgId },
  } = f;
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  const [root] = await db.insert(schema.issues).values(task(f, 1)).returning();
  if (!root) throw Error("missing root");
  const [step] = await db
    .insert(schema.issues)
    .values({ ...task(f, 2), parentIssueId: root.id })
    .returning();
  if (!step) throw Error("missing step");
  await db.update(schema.issues).set({ parentIssueId: step.id }).where(eq(schema.issues.id, root.id));
  const [foreign] = await db
    .insert(schema.issues)
    .values({ ...task(f, 3), orgId: other.id, parentIssueId: step.id })
    .returning();
  if (!foreign) throw Error("missing task");
  await setIssueAudience({ db }, person(owner.id), orgId, root.id, { mode: "people", userIds: [owner.id] });
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
  expect(
    jobs
      .filter((j) => j.payload.kind === "issue")
      .map((j) => j.payload.sourceId)
      .sort(),
  ).toEqual([root.id, step.id].sort());
  expect((await db.select().from(schema.issues).where(eq(schema.issues.id, foreign.id)))[0]?.restricted).toBe(false);
});

// ac4bede1aa, 80e5f9ba84. A hidden step cuts off that entire branch during removal.
test("deletion follows precisely the visible paths and queues only deleted ids", async () => {
  const f = await setup();
  const {
    db,
    owner,
    pubsub,
    org: { id: orgId },
  } = f;
  const reader = await addMember(db, orgId, "member", "guest");
  const rows = Array.from({ length: 31 }, (_, i) => ({
    ...task(f, i + 1),
    createdById: reader.id,
    id: crypto.randomUUID(),
  }));
  const removed = new Set<string>();
  const input = rows.map((row, i) => {
    const parent = rows[Math.floor((i - 1) / 2)];
    const restricted = i % 3 === 2;
    if (!restricted && (!parent || removed.has(parent.id))) removed.add(row.id);
    return { ...row, parentIssueId: parent?.id ?? null, restricted, audienceUserIds: restricted ? [owner.id] : [] };
  });
  const root = input[0];
  if (!root) throw Error("missing task");
  await db.insert(schema.issues).values(input);
  await deleteIssue({ db, pubsub }, reader.id, orgId, root.id);
  const kept = await db.select().from(schema.issues).where(eq(schema.issues.orgId, orgId));
  expect(kept.map((r) => r.id).sort()).toEqual(
    input
      .filter((r) => !removed.has(r.id))
      .map((r) => r.id)
      .sort(),
  );
  for (const r of kept) {
    const original = input.find((i) => i.id === r.id)?.parentIssueId;
    expect(r.parentIssueId).toBe(original && !removed.has(original) ? original : null);
  }
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
  expect(
    jobs
      .filter((j) => j.payload.kind === "issue")
      .map((j) => j.payload.sourceId)
      .sort(),
  ).toEqual([...removed].sort());
});

test("changing a task's audience batches inherited edits and indexing while keeping individual assignees", async () => {
  const f = await setup();
  const {
    db,
    owner,
    org: { id: orgId },
  } = f;
  const guest = await addMember(db, orgId, "member", "guest");
  const named = await addMember(db, orgId, "member", "named");
  const [parent] = await db.insert(schema.issues).values(task(f, 1)).returning();
  if (!parent) throw Error("missing task");
  const steps = await db
    .insert(schema.issues)
    .values(
      Array.from({ length: 100 }, (_, i) => ({
        ...task(f, i + 2),
        parentIssueId: parent.id,
        restricted: i % 5 === 0,
        audienceUserIds: i % 5 === 0 ? [guest.id] : [],
      })),
    )
    .returning();
  await db
    .insert(schema.issueAssignees)
    .values(
      steps
        .filter((s) => s.number % 2 === 0)
        .map((s) => ({ orgId, issueId: s.id, assigneeType: "person", assigneeId: guest.id })),
    );
  const { queries } = await countQueries(() =>
    setIssueAudience({ db }, person(owner.id), orgId, parent.id, { mode: "people", userIds: [named.id] }),
  );
  const changed = await db.select().from(schema.issues).where(eq(schema.issues.orgId, orgId));
  for (const r of changed) {
    expect(r.restricted).toBeTrue();
    expect(r.audienceUserIds).toEqual(
      (r.number - 2) % 5 === 0 ? [guest.id] : r.number % 2 === 0 ? [guest.id, named.id].sort() : [named.id],
    );
  }
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
  expect(
    jobs
      .filter((j) => j.payload.kind === "issue")
      .map((j) => j.payload.sourceId)
      .sort(),
  ).toEqual(
    changed
      .filter((r) => (r.number - 2) % 5 !== 0)
      .map((r) => r.id)
      .sort(),
  );
  expect(queries).toBeLessThan(30);
});

test("a step's private audience is compared by ids even when two lists print identically", async () => {
  const f = await setup();
  const {
    db,
    owner,
    org: { id: orgId },
  } = f;
  const before = ["a", "b,c"];
  const other = ["a,b", "c"];
  const [parent] = await db
    .insert(schema.issues)
    .values({ ...task(f, 1), restricted: true, audienceUserIds: before })
    .returning();
  if (!parent) throw Error("missing parent");
  await db.insert(schema.issues).values(
    [before, other, [...before].reverse()].map((audienceUserIds, i) => ({
      ...task(f, 2 + i),
      parentIssueId: parent.id,
      restricted: true,
      audienceUserIds,
    })),
  );
  await setIssueAudience({ db }, person(owner.id), orgId, parent.id, { mode: "people", userIds: [owner.id] });
  const rows = await db.select().from(schema.issues).where(eq(schema.issues.orgId, orgId));
  for (const r of rows) expect(r.audienceUserIds).toEqual(r.number === 3 ? other : [owner.id]);
});
