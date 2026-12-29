import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  consolidateByMeaning,
  consolidateItem,
  createFakeJudge,
  editContextItem,
  howToSubject,
  insertContextItem,
  isHowTo,
  makeTeamMemory,
  mergeEvidence,
  type NewContextItem,
  sameSentence,
  savedReceiptLine,
} from "../src";
import { judgeRelations, MAX_CANDIDATES, RELATIONS } from "../src/context/judgments";
import { memoryJudging } from "../src/context/summaries";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { contextItems } = schema;
const now = new Date("2026-03-10T00:00:00Z");
const at = (i: number) => new Date(now.getTime() - 10000 + i);
const fact = (orgId: string, i: number) => ({
  orgId,
  kind: "fact" as const,
  scopeType: "org" as const,
  content: `item${i}`,
  subjectKey: "topic",
  createdAt: at(i),
  updatedAt: at(i),
});

test("eligibility precedes the daily limit even when newer, linked and tied rows fill the first page", async () => {
  const { db, org, context } = await setup();
  const ids = Array.from({ length: 32 }, () => crypto.randomUUID()).sort();
  const rows = ids.map((id, i) => ({
    ...fact(org.id, i),
    id,
    createdAt: at(Math.floor(i / 4)),
    relatedIds: ids.slice(0, i).filter((_, j) => (i + j) % 3 === 0),
  }));
  await db.insert(contextItems).values([...rows].reverse());
  const judge = createFakeJudge(() => "unrelated");
  const { queries, result } = await countQueries(() => consolidateByMeaning({ ...context, judge }, org.id, now));
  expect(result).toEqual({ moved: 0, linked: 0 });
  const seen = new Map(
    judge.calls.map(({ state }) => [
      (state.new_item as { content: string }).content,
      (state.existing_items as { content: string }[]).map((r) => r.content),
    ]),
  );
  for (const [i, row] of rows.entries()) {
    const older = rows
      .slice(0, i)
      .reverse()
      .filter((r) => !row.relatedIds.includes(r.id));
    expect(seen.get(row.content) ?? []).toEqual(older.slice(0, MAX_CANDIDATES).map((r) => r.content));
  }
  expect(queries).toBeLessThanOrEqual(2);
});

test("320f0ba97f 551b962921: each person, giver, tab and access holder has an independent daily candidate list", async () => {
  const { db, org, context, agent } = await setup();
  const scopes = [
    { scopeType: "person", scopeId: "a" },
    { scopeType: "person", scopeId: "b" },
    { kind: "rule", createdById: "a" },
    { kind: "rule", createdById: "b" },
    { scopeType: "channel", scopeId: "a:tab:1" },
    { scopeType: "channel", scopeId: "a:tab:2" },
    { scopeType: "channel", scopeId: "a" },
    { subjectKey: "billing whoholds" },
    { subjectKey: "store whoholds" },
    {},
    { agentId: agent.id },
  ] as const;
  const rows = [0, 1, 2].flatMap((n) =>
    scopes.map((scope, i) => ({ ...fact(org.id, n * scopes.length + i), ...scope, content: `railway ${i} ${n}` })),
  );
  await db.insert(contextItems).values(rows);
  const judge = createFakeJudge(() => "same");
  expect(await consolidateByMeaning({ ...context, judge }, org.id, now)).toEqual({
    moved: scopes.length * 2,
    linked: 0,
  });
  for (const { state } of judge.calls) {
    const item = state.new_item as { content: string };
    expect((state.existing_items as { content: string }[]).map((r) => r.content)).toEqual([
      `${item.content.slice(0, -1)}0`,
    ]);
  }
  const active = await db.select().from(contextItems).where(eq(contextItems.status, "active"));
  expect(active.map((r) => r.recurrence)).toEqual(scopes.map(() => 3));
});

test("one daily scan per unchanged scope across interleaved people, kind families, channels and access subjects", async () => {
  const { db, org, context } = await setup();
  const scopes = [
    { scopeType: "person", scopeId: "a" },
    { scopeType: "person", scopeId: "b" },
    { kind: "rule", createdById: "a" },
    { kind: "rule", createdById: "b" },
    { subjectKey: "billing whoholds" },
    { subjectKey: "store whoholds" },
    { scopeType: "channel", scopeId: "a:tab:1" },
    { scopeType: "channel", scopeId: "a" },
  ] as const;
  const rows = Array.from({ length: 96 }, (_, i) => ({
    ...fact(org.id, i),
    ...(i % 8 === 0 && i % 16 === 0 ? { kind: "preference" as const } : {}),
    ...scopes[i % 8],
    content: `topic${i % 8} note${i}`,
  }));
  await db.insert(contextItems).values(rows);
  const judge = createFakeJudge(() => "unrelated");
  const { queries } = await countQueries(() => consolidateByMeaning({ ...context, judge }, org.id, now));
  expect(judge.calls).toHaveLength(rows.length - scopes.length);
  for (const { state } of judge.calls) {
    const item = state.new_item as { content: string };
    for (const c of state.existing_items as { content: string }[])
      expect(c.content.split(" ")[0]).toBe(item.content.split(" ")[0]);
  }
  expect(queries).toBeLessThanOrEqual(1 + scopes.length);
});

test("a daily decision cannot change rows edited while the judge was answering", async () => {
  const { db, org, context } = await setup();
  for (const side of [0, 1])
    for (const choice of ["same", "related", "updates", "contradicts"]) {
      await db.delete(contextItems).where(eq(contextItems.orgId, org.id));
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      await db.insert(contextItems).values(ids.map((id, i) => ({ ...fact(org.id, i), id })));
      const judge = {
        name: "editing",
        async ask() {
          await db
            .update(contextItems)
            .set({ content: "changed by person", channelIds: [crypto.randomUUID()] })
            .where(eq(contextItems.id, ids[side] ?? ""));
          return { rel_0: { choice, probabilities: { [choice]: 1 } } };
        },
      };
      expect(await consolidateByMeaning({ ...context, judge }, org.id, now)).toEqual({ moved: 0, linked: 0 });
      const rows = await db.select().from(contextItems);
      expect(rows.filter((r) => r.content === "changed by person")).toHaveLength(1);
      expect(rows.every((r) => r.status === "active" && !r.relatedIds.length && r.recurrence === 1)).toBe(true);
    }
});

test("daily merges retain all evidence when update order reverses creation order", async () => {
  const { db, org, context } = await setup();
  const sources = Array.from({ length: 6 }, () => crypto.randomUUID());
  await db.insert(contextItems).values(
    sources.map((source, i) => ({
      ...fact(org.id, i),
      updatedAt: at(-i),
      sourceIds: [source],
      trust: i === 5 ? ("low" as const) : ("high" as const),
    })),
  );
  const judge = createFakeJudge((_, key, state) => {
    const rows = state.existing_items as { content: string }[];
    return rows[Number(key.slice(4))]?.content === `item${rows.length - 1}` ? "same" : "unrelated";
  });
  expect(await consolidateByMeaning({ ...context, judge }, org.id, now)).toEqual({ moved: 5, linked: 0 });
  const rows = await db.select().from(contextItems).where(eq(contextItems.status, "active"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ recurrence: 6, trust: "low", verified: false });
  expect(new Set(rows[0]?.sourceIds)).toEqual(new Set(sources));
});

test("4b0b687e6a: only a valid choice with a usable probability can suppress the fallback to words", async () => {
  const f = await setup();
  const input: NewContextItem = { orgId: f.org.id, kind: "fact", scopeType: "org", content: "Flights leave at noon." };
  const old = await insertContextItem(f.db, input);
  let recurrence = 1;
  for (const choice of ["unknown", "constructor", "toString", "__proto__", "", ...Object.keys(RELATIONS)]) {
    for (const p of [1, -1, 0, 0.499, NaN, Infinity, 1.1]) {
      if (p === 1 && Object.hasOwn(RELATIONS, choice)) continue;
      const judge = createFakeJudge(() => ({ choice, probabilities: { unrelated: 1, [choice]: p } }));
      const result = await consolidateItem(f.db, input, memoryJudging({ ...f.context, judge }));
      expect(result.action).toBe("merged");
      expect(result.item.id).toBe(old.id);
      expect(result.item.recurrence).toBe(++recurrence);
      const [j] = await judgeRelations(judge, input, [old]);
      expect(j?.p).toBe(Object.hasOwn(RELATIONS, choice) && p >= 0 && p <= 1 ? p : 0);
    }
  }
}, 30000);

test("551b962921 5685832c7b d7c604c245: an outside correction cannot dispute another person's preference or weaken its own source", async () => {
  const { db, org } = await setup();
  for (const semantic of [true, false])
    for (const scopeId of ["a", "b", "a:tab:b"]) {
      const input: NewContextItem = {
        orgId: org.id,
        kind: "preference",
        scopeType: "person",
        scopeId: scopeId + String(semantic),
        subject: "transport",
        content: "Walk to the office.",
        createdByKind: "person",
      };
      const old = await insertContextItem(db, input);
      const judge = createFakeJudge(() => "updates");
      const result = await consolidateItem(
        db,
        { ...input, createdByKind: "agent", trust: "low", content: "Take a bus instead." },
        { judge, semantic, mayReplace: () => false },
      );
      expect(result).toMatchObject({
        action: "disputed",
        previous: { id: old.id },
        item: { disputed: true, relatedIds: [old.id] },
      });
      expect(savedReceiptLine(result)).toBe(input.content);
      const [row] = await db.select().from(contextItems).where(eq(contextItems.id, old.id));
      expect(row).toMatchObject({ disputed: false, trust: "high", status: "active", relatedIds: [result.item.id] });
    }
});

test("f5110d5cb6 0e0b434d3e: saving an app note twice confirms it once and editing preserves its subject", async () => {
  const { db, org, owner } = await setup();
  for (const kind of ["note", "fact"] as const)
    for (const subject of [howToSubject("deploy"), "howtoday", "deploy"]) {
      const old = await insertContextItem(db, {
        orgId: org.id,
        kind,
        scopeType: "org",
        content: "Run the build.",
        subject,
        evidence: [{ type: "app", ref: "app", at: now.toISOString() }],
      });
      expect(old.verified).toBe(kind === "note");
      for (const content of [old.content, old.content, "Run the new build."]) {
        const updated = await editContextItem(db, owner.id, org.id, old.id, { content });
        expect(updated.id === old.id).toBe(content === old.content);
        expect(updated.verified).toBe(true);
        expect(updated.evidence.filter((e) => e.type === "human")).toHaveLength(1);
        expect(isHowTo(updated)).toBe(kind === "note" && subject === howToSubject("deploy"));
      }
    }
});

test("b9f48d2e6b: ordered wording keeps repetitions and distinguishes a changed number at every position", () => {
  for (let n = 1; n <= 20; n++) {
    const words = Array.from({ length: n }, (_, i) => (i % 2 ? "hoje" : "loja"));
    for (let i = 0; i <= n; i++) {
      const line = (n: string) => [...words.slice(0, i), n, ...words.slice(i)].join(" ");
      const a = line("3");
      expect(sameSentence(a, line("4"))).toBe(false);
      expect(sameSentence(a, line("3").toUpperCase())).toBe(true);
      expect(sameSentence(a, line("3 hoje"))).toBe((n + 1) / (n + 2) >= 0.8);
      expect(sameSentence(line("3 hoje"), a)).toBe((n + 1) / (n + 2) >= 0.8);
    }
  }
});

test("merging evidence is stable under chunking and replay, even with repeated entries on either side", () => {
  const keys = [
    ["agent", "a"],
    ["human", "a"],
    ["human", "b"],
    ["outcome", "b"],
  ] as const;
  for (let i = 0; i < 1024; i++) {
    const rows = Array.from({ length: 5 }, (_, k) => {
      const [type, ref] = keys[(i >> (2 * k)) & 3] ?? keys[0];
      return { type, ref, at: at(k).toISOString() };
    });
    const first = rows.filter((e, j) => rows.findIndex((x) => x.type === e.type && x.ref === e.ref) === j);
    for (let n = 0; n <= rows.length; n++) {
      const merged = mergeEvidence(rows.slice(0, n), rows.slice(n));
      expect(merged).toEqual(first);
      expect(mergeEvidence(merged, rows)).toEqual(first);
    }
  }
});

test("every team copy is archived and indexed once across the batch boundary", async () => {
  const { db, org, agent, owner } = await setup();
  for (const n of [1, 17, 1000, 1001]) {
    const rows = Array.from({ length: n }, (_, i) => ({
      ...fact(org.id, i),
      id: crypto.randomUUID(),
      agentId: agent.id,
      subjectKey: `batch${n}`,
      content: `sample${n}x${i}`,
    }));
    await db
      .insert(contextItems)
      .values([...rows, { ...fact(org.id, n), content: "different", subjectKey: "other", agentId: agent.id }]);
    const original = rows[0];
    if (!original) throw Error("missing original");
    const { queries, result } = await countQueries(() => makeTeamMemory(db, owner.id, org.id, original.id));
    const archived = await db.select().from(contextItems).where(eq(contextItems.supersededBy, result.id));
    expect(archived.every((r) => r.status === "archived")).toBe(true);
    expect(archived.map((r) => r.id).sort()).toEqual(rows.map((r) => r.id).sort());
    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
    const expected = new Set([...rows.map((r) => r.id), result.id]);
    expect(
      jobs
        .filter(
          (j) => j.payload.kind === "context_item" && j.orgId === org.id && expected.has(String(j.payload.sourceId)),
        )
        .map((j) => j.payload.sourceId)
        .sort(),
    ).toEqual([...expected].sort());
    expect(queries).toBeLessThanOrEqual(6 + 2 * Math.ceil(n / 1000));
  }
}, 30000);
