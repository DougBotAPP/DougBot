import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { customModelId, customModelOf, setCustomModels } from "@dougbot/providers";
import { enableCaches } from "../src/cache";
import { invalidateDefaults } from "../src/credentials";
import { loadEndpointModels } from "../src/endpoints";
import { missionAiSummaries } from "../src/mission-ai";
import { missionBrief } from "../src/mission-brief";
import {
  askDecision,
  decideSuggestion,
  getMission,
  getMissionByThread,
  listMissions,
  missionCounts,
  missionViews,
  planPrompt,
} from "../src/missions";
import {
  KEEP_GOING_PROMPT,
  keepGoingBlocker,
  missionAsksPerson,
  missionReportSince,
  missionTurnFor,
} from "../src/missions-engine";
import { addMember, setupEach } from "./fixtures";
import { pairedMachine } from "./mission-helpers";

const setup = setupEach(afterEach);
const uuid = () => crypto.randomUUID();

async function board(n: number) {
  const f = await setup();
  const { db, org, owner, general, agent } = f;
  const rows = await db
    .insert(schema.missions)
    .values(
      Array.from({ length: n }, (_, i) => ({
        orgId: org.id,
        ownerId: owner.id,
        channelId: general.id,
        agentId: agent.id,
        threadRootId: uuid(),
        mainSessionId: uuid(),
        title: `Title ${i}`,
        goal: `Goal ${i}`,
        status: "active" as const,
      })),
    )
    .returning();
  const otherChannel = uuid();
  await db.insert(schema.channels).values({ id: otherChannel, orgId: org.id, name: "elsewhere" });
  return { db, org, owner, rows, otherChannel };
}
function message(r: { orgId: string; channelId: string; threadRootId: string; agentId: string }) {
  return {
    orgId: r.orgId,
    channelId: r.channelId,
    threadId: r.threadRootId,
    authorType: "agent" as const,
    authorAgentId: r.agentId,
    body: "reply",
  };
}

test("mission suggestions agree across list, sidebar and detail for every mix of visible and removed replies", async () => {
  const f = await board(12);
  const { db, org, owner, rows, otherChannel } = f;
  for (const [i, r] of rows.entries()) {
    const meta = { missionSuggestion: { missionId: r.id, status: "pending" } };
    const pending = { ...message(r), meta };
    await db
      .insert(schema.messages)
      .values([
        ...Array.from({ length: i % 4 }, () => pending),
        { ...pending, threadId: uuid() },
        { ...pending, deletedAt: new Date() },
        { ...pending, channelId: otherChannel },
        { ...pending, meta: { missionSuggestion: { missionId: r.id, status: "accepted" } } },
      ]);
  }
  const expected = rows
    .filter((_, i) => i % 4)
    .map((r) => r.id)
    .sort();
  const list = await listMissions(f, owner.id, org.id, { status: "waiting_you" });
  expect(list.missions.map((r) => r.id).sort()).toEqual(expected);
  expect(list.counts.waitingYou).toBe(expected.length);
  const all = await listMissions(f, owner.id, org.id);
  for (const [i, r] of rows.entries()) {
    const detail = await getMission(f, owner.id, org.id, r.id);
    expect(detail.pending.suggestions).toBe(i % 4);
    expect(all.missions.find((m) => m.id === r.id)?.pending).toEqual(detail.pending);
  }
});

test("invisible suggestions cannot be answered", async () => {
  const f = await board(3);
  for (const [i, r] of f.rows.entries()) {
    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        ...message(r),
        meta: { missionSuggestion: { missionId: r.id, status: "pending" } },
        ...(i === 0 ? { deletedAt: new Date() } : i === 1 ? { channelId: f.otherChannel } : { threadId: uuid() }),
      })
      .returning();
    if (!msg) throw Error("missing suggestion");
    for (const answer of ["accepted", "declined"] as const)
      await expect(decideSuggestion(f, f.owner.id, f.org.id, r.id, msg.id, answer)).rejects.toMatchObject({
        code: "mission.suggestion_not_found",
      });
  }
});

test("44fc7b9518 — the last visible report belongs to the run, including ties at its start", async () => {
  const { db, rows, otherChannel } = await board(6);
  for (const [i, r] of rows.entries()) {
    const createdAt = new Date(1700000000000 + i * 10000);
    const report = { ...message(r), createdAt, meta: { missionReport: { missionId: r.id } } };
    const run = { ...r, createdAt };
    await db.insert(schema.messages).values([
      { ...report, createdAt: new Date(+createdAt - 1) },
      { ...report, threadId: uuid() },
      { ...report, authorAgentId: null, authorType: "person" },
      { ...report, channelId: otherChannel },
      { ...report, meta: {} },
      { ...report, deletedAt: new Date(), createdAt: new Date(+createdAt + 100) },
    ]);
    expect(await missionReportSince(db, run, r.threadRootId)).toBe("");
    const ids = Array.from({ length: i + 2 }, uuid).sort();
    await db.insert(schema.messages).values(ids.map((id) => ({ ...report, id, body: id })).reverse());
    expect(await missionReportSince(db, run, r.threadRootId)).toBe(ids.at(-1) ?? "");
    expect(await missionReportSince(db, run, null)).toBe("");
  }
});

test("61b7205ff6 — top-level triggers and absent roots never open a mission session or read the database", async () => {
  const { db, rows } = await board(8);
  const checked = await countQueries(async () => {
    for (const r of rows)
      for (const threadRootId of [r.threadRootId, ""])
        for (const agentId of [r.agentId, uuid()]) {
          expect(
            await missionTurnFor(db, { ...r, agentId, threadRootId, triggerMessageId: r.threadRootId }),
          ).toBeNull();
        }
  });
  expect(checked.queries).toBe(0);
});

test("UUID-shaped malformed filters never reach a uuid cast", async () => {
  const f = await board(1);
  for (const value of ["-".repeat(36), "f".repeat(36), ...Array.from({ length: 6 }, () => uuid().replace("-", "f"))]) {
    for (const filter of [{ agentId: value }, { channelId: value }])
      expect(await missionCounts(f.db, f.owner.id, f.org.id, filter)).toEqual({ active: 0, waitingYou: 0, closed: 0 });
    await expect(getMissionByThread(f, f.owner.id, f.org.id, value)).rejects.toMatchObject({
      code: "mission.not_found",
    });
    await expect(getMission(f, f.owner.id, f.org.id, value)).rejects.toMatchObject({ code: "mission.not_found" });
  }
});

test("mission model reads scale with workspaces, including duplicated and missing models", async () => {
  const { db, org, credential } = await setup();
  const models = Array.from({ length: 100 }, (_, i) => ({ id: `test-${i}` }));
  await db
    .update(schema.providerCredentials)
    .set({ provider: "custom", options: sql`${JSON.stringify({ endpoint: { models } })}::jsonb` })
    .where(eq(schema.providerCredentials.id, credential.id));
  const second = uuid();
  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: uuid(),
    orgId: org.id,
    ai: { brain: "model" as const, model: customModelId(credential.id, `test-${i}`), account: null, effort: null },
  }));
  const other = rows.map((r) => ({ ...r, id: uuid(), orgId: second }));
  const known = new Set(rows.slice(0, 100));
  const counts = [];
  for (const batch of [rows, [...rows, ...other], [...other, ...rows], rows.slice(0, 1)]) {
    const { result: read, queries } = await countQueries(() => missionAiSummaries(db, batch));
    for (const r of batch)
      expect(read(r)).toEqual({
        brain: "model",
        model: r.ai.model,
        provider: known.has(r) ? "custom" : null,
      });
    counts.push(queries);
  }
  expect(counts).toEqual([1, 2, 2, 1]);
  await db
    .update(schema.providerCredentials)
    .set({ revokedAt: new Date() })
    .where(eq(schema.providerCredentials.id, credential.id));
  const read = await missionAiSummaries(db, rows);
  for (const row of rows) expect(read(row)?.provider).toBeNull();
});

test("1d418bfb58, d5eaffdfcb — only unanswered cards stop work, and existing follow-ups prevent a duplicate wake", async () => {
  const { db, rows, owner, org } = await board(24);
  const member = await addMember(db, org.id, "member");
  const outsider = await addMember(db, org.id, "member", "guest");
  for (const [i, r] of rows.entries()) {
    const ref = { orgId: r.orgId, missionId: r.id };
    const status = (["pending", "provisional", "taken"] as const)[i % 3] ?? "taken";
    await db.insert(schema.missionDecisions).values({ ...ref, question: "Which?", options: ["A", "B"], status });
    await db.insert(schema.missionReviews).values({ ...ref, title: "Review", status: i & 1 ? "pending" : "approved" });
    await db.insert(schema.missionDeliveries).values({ ...ref, status: i & 2 ? "pending" : "accepted" });
    await db
      .insert(schema.missionParticipants)
      .values({ ...ref, userId: member.id, role: i & 1 ? "decide" : "comment" });
    await db
      .insert(schema.missionJoinRequests)
      .values({ ...ref, userId: outsider.id, status: i & 4 ? "accepted" : "pending" });
    await db.insert(schema.missionEvents).values({ ...ref, kind: "command_prompt", data: { promptId: r.id } });
    if (i & 8)
      await db.insert(schema.missionEvents).values({ ...ref, kind: "command_decided", data: { promptId: r.id } });
    const items = Array.from({ length: 60 }, (_, j) => ({
      id: String(j),
      title: r.title,
      status: j % 3 === 0 ? ("doing" as const) : ("done" as const),
    }));
    await db.insert(schema.missionPlanVersions).values([
      { ...ref, version: 2, items },
      { ...ref, version: 1, items: [] },
    ]);
    const waits = status === "pending" || !!(i & 3);
    expect(await missionAsksPerson(db, r.id)).toBe(waits);
    const working = { ...r, machineId: uuid() };
    expect(await keepGoingBlocker(db, working)).toBe(waits ? "waiting_person" : null);
    const follow = { ...message(r), meta: { notice: { kind: "follow_up", refs: { state: "pending" } } } };
    await db.insert(schema.messages).values([
      { ...follow, deletedAt: new Date() },
      { ...follow, threadId: uuid() },
    ]);
    expect(await keepGoingBlocker(db, working)).toBe(waits ? "waiting_person" : null);
    await db.insert(schema.messages).values(follow);
    expect(await keepGoingBlocker(db, working)).toBe(waits ? "waiting_person" : "wakes_later");
  }
  for (const user of [owner, member, outsider]) {
    const { result: views, queries } = await countQueries(() => missionViews(db, rows, user.id, false));
    for (const [i, v] of views.entries()) {
      const role = user === owner ? "owner" : user === outsider ? "none" : i & 1 ? "decide" : "comment";
      const acts = role === "owner" || role === "decide";
      expect(v.role).toBe(role);
      expect(v.canAct).toBe(acts);
      expect(v.joinRequested).toBe(role === "none" && !(i & 4));
      expect(v.pending).toEqual({
        decisions: +(i % 3 === 0),
        provisional: +(i % 3 === 1),
        reviews: i & 1,
        deliveries: +(acts && !!(i & 2)),
        commands: +(acts && !(i & 8)),
        joinRequests: +(acts && !(i & 4)),
        suggestions: 0,
      });
      expect(v.plan.doing).toBe(20);
      expect(v.plan.items.map((it) => it.id)).toEqual(Array.from({ length: 40 }, (_, j) => String(j)));
    }
    expect(queries).toBeLessThanOrEqual(2);
  }
});

test("d1673fbf14, 0569c93799, 7c27073544 — leave the person's checkout alone, hand off directly and omit button labels", async () => {
  const { db, rows } = await board(6);
  for (const [i, r] of rows.entries()) {
    const repoDir = i % 2 ? `/home/person/project-${i}` : `/Users/someone/my project ${i}`;
    const worktreePath = `copies/${i}`;
    await db
      .update(schema.missions)
      .set({ repoDir, worktreePath, worktreeState: "ready", branch: `work-${i}` })
      .where(eq(schema.missions.id, r.id));
    const brief = await missionBrief(db, r.id);
    expect(brief).toContain("never write, commit or merge there");
    expect(brief).toContain(worktreePath);
    expect(brief).not.toContain(repoDir);
    for (const text of [brief, KEEP_GOING_PROMPT]) {
      expect(text).toContain("ask_user");
      expect(text).toContain("waiting_you");
      expect(text).toContain("ask for it directly");
    }
    const prompt = planPrompt({
      ...r,
      findings: i % 2 ? [{ kind: "read", text: r.title }] : [],
      team: i % 3 ? [{ agentId: uuid(), job: "reproduce", delivers: "advice" }] : [],
    });
    expect(prompt).toContain("never name the button");
    for (const text of [prompt, brief]) expect(text).not.toMatch(/(?:press|click|tap) (?:the )?["']?Start\b/i);
  }
});

test("mission account summaries stay in their own workspace for either input order", async () => {
  const f = await setup();
  const { machineId } = await pairedMachine(f);
  const accounts = Array.from({ length: 5 }, (_, i) => ({
    id: uuid(),
    orgId: f.org.id,
    machineId,
    kind: "claude_code",
    label: "plan",
    provider: `provider-${i}`,
  }));
  await f.db.insert(schema.machineAccounts).values(accounts);
  const other = uuid();
  const rows = accounts.flatMap((a) =>
    [other, f.org.id].map((orgId) => ({
      id: uuid(),
      orgId,
      ai: { brain: "claude_code" as const, account: a.id, model: null, effort: null },
    })),
  );
  for (const batch of [rows, [...rows].reverse()]) {
    const { result: read, queries } = await countQueries(() => missionAiSummaries(f.db, batch));
    expect(queries).toBe(1);
    for (const [i, row] of rows.entries())
      expect(read(row)).toEqual({
        brain: "claude_code",
        model: null,
        provider: row.orgId === other ? null : `provider-${Math.floor(i / 2)}`,
      });
  }
});

test("the endpoint index is reused while fresh and restored after a transaction, replacement or revocation", async () => {
  const { db, org, credential } = await setup();
  const model = customModelId(credential.id, "first");
  const current = () => customModelOf(org.id, model);
  enableCaches();
  try {
    for (const label of ["alpha", "beta", "gamma"]) {
      await db
        .update(schema.providerCredentials)
        .set({
          provider: "custom",
          revokedAt: null,
          options: sql`${JSON.stringify({ endpoint: { models: [{ id: "first", label }] } })}::jsonb`,
        })
        .where(eq(schema.providerCredentials.id, credential.id));
      invalidateDefaults(org.id);
      await loadEndpointModels(db, org.id);
      const original = current();
      expect(original?.label).toBe(label);
      await expect(
        db.transaction(async (tx) => {
          await tx
            .update(schema.providerCredentials)
            .set({ revokedAt: new Date() })
            .where(eq(schema.providerCredentials.id, credential.id));
          await loadEndpointModels(tx, org.id);
          expect(current()).toBeUndefined();
          throw Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      const warm = await countQueries(async () => {
        for (let i = 0; i < 5; i++) {
          await loadEndpointModels(db, org.id);
          expect(current()).toBe(original);
          if (i === 2) setCustomModels(org.id, {});
        }
      });
      expect(warm.queries).toBe(0);
      await db
        .update(schema.providerCredentials)
        .set({ revokedAt: new Date() })
        .where(eq(schema.providerCredentials.id, credential.id));
      invalidateDefaults(org.id);
      await loadEndpointModels(db, org.id);
      expect(current()).toBeUndefined();
    }
  } finally {
    enableCaches(false);
    setCustomModels(org.id, {});
  }
});

test("97cbfa6851: decisions retain the first four different normalized options and honor exact recommendation before case folding", async () => {
  const { db, rows } = await board(1);
  const mission = rows[0];
  if (!mission) throw Error("Missing mission");
  await db.insert(schema.messages).values({ ...message(mission), id: mission.threadRootId, threadId: null });
  for (const blocking of [true, false]) {
    for (const n of [1, 2, 3, 4, 5]) {
      const values = ["Plan A", "Plan B", "plan b", "Plan D", "Plan E"].slice(0, n);
      const options = values.flatMap((o) => [null, " ", o.replace(" ", "  "), o]);
      const input = { blocking, question: "Which?", options };
      if (n === 1) {
        await expect(askDecision({ db }, mission, null, input)).rejects.toThrow("2 to 4 different options");
        continue;
      }
      if (n === 5)
        Object.defineProperty(options, 16, {
          get() {
            throw Error("Read fifth option");
          },
        });
      for (const recommendation of ["plan b", "PLAN B", "Plan E"]) {
        const decision = await askDecision({ db }, mission, null, { ...input, recommendation });
        const expected =
          recommendation === "Plan E" ? null : recommendation === "plan b" && n >= 3 ? "plan b" : "Plan B";
        expect(decision.options).toEqual(values.slice(0, 4));
        expect(decision.recommendation).toBe(expected);
        expect(decision.chosen).toBe(blocking ? null : (expected ?? "Plan A"));
        expect(decision.status).toBe(blocking ? "pending" : "provisional");
      }
    }
  }
});
