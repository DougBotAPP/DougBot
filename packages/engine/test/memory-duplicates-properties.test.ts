import { afterEach, expect, test } from "bun:test";
import { countQueries, type Database, eq, schema } from "@dougbot/db";
import {
  addContextItemByPerson,
  consolidateOrg,
  createAgent,
  decayAgentSkills,
  SKILL_ARCHIVE_AFTER_DAYS,
  shareAcrossAgents,
} from "../src";
import { type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { contextItems, outbox } = schema;
const now = new Date("2026-03-10T00:00:00Z");
const at = new Date(now.getTime() - 4 * 86400000);
function note(orgId: string, content: string) {
  return {
    orgId,
    id: crypto.randomUUID(),
    kind: "note" as const,
    content,
    subjectKey: content,
    scopeType: "org",
    createdAt: at,
    updatedAt: at,
  };
}

function beforeWrite(db: Database, change: () => Promise<unknown>) {
  let ran = false;
  return new Proxy(db, {
    get(target, key) {
      if (key === "transaction")
        return async (...args: Parameters<typeof target.transaction>) => {
          if (!ran) {
            ran = true;
            await change();
          }
          return target.transaction(...args);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("changes on either side invalidate just that duplicate group, including changes without an updatedAt bump", async () => {
  const { org, db, context } = await setup();
  const groups = Array.from({ length: 6 }, (_, i) =>
    Array.from({ length: 3 }, () => note(org.id, `group${i}`)).sort((a, b) => a.id.localeCompare(b.id)),
  );
  await db.insert(contextItems).values(groups.flat().reverse());
  const guarded = beforeWrite(db, async () => {
    for (const [i, group] of groups.slice(0, -1).entries()) {
      const id = group[i % 3]?.id ?? "";
      if (i === 2) await db.delete(contextItems).where(eq(contextItems.id, id));
      else
        await db
          .update(contextItems)
          .set(
            [
              { channelIds: [crypto.randomUUID()] },
              { content: "edited" },
              {},
              { recurrence: 42 },
              { status: "archived" as const },
            ][i] ?? {},
          )
          .where(eq(contextItems.id, id));
    }
  });
  const result = await consolidateOrg({ ...context, db: guarded }, org.id, now);
  expect(result.merged).toBe(2);
  const current = await db.select().from(contextItems);
  expect(
    current
      .filter((r) => r.supersededBy !== null)
      .map((r) => r.id)
      .sort(),
  ).toEqual((groups.at(-1) ?? []).slice(1).map((r) => r.id));
  expect(current.find((r) => r.id === groups[3]?.[0]?.id)?.recurrence).toBe(42);
  expect(current.find((r) => r.id === groups[1]?.[1]?.id)?.content).toBe("edited");
  expect(current.filter((r) => r.recurrence !== 1)).toHaveLength(2);
});

test("a competing pass consumes each duplicate once, including its outbox work", async () => {
  const { org, db, context } = await setup();
  const rows = Array.from({ length: 9 }, () => note(org.id, "same"));
  await db.insert(contextItems).values(rows);
  const guarded = beforeWrite(db, async () =>
    expect((await consolidateOrg(context, org.id, now)).merged).toBe(rows.length - 1),
  );
  expect((await consolidateOrg({ ...context, db: guarded }, org.id, now)).merged).toBe(0);
  expect(await db.select().from(outbox).where(eq(outbox.kind, "search.index"))).toHaveLength(rows.length);
});

test("2f9c08e196: repeated facts from an app stay private to their agent and never count as a person's confirmation", async () => {
  const { org, db, context, owner, agent } = await setup();
  for (const kind of ["fact", "note"] as const) {
    await expect(
      addContextItemByPerson(db, owner.id, org.id, { kind, content: "routine", viaApp: true }),
    ).rejects.toThrow("own memory");
  }
  for (const n of [1, 2, 7])
    for (let i = 0; i < n; i++)
      await addContextItemByPerson(db, owner.id, org.id, {
        kind: "fact",
        content: `route${n}`,
        agentId: agent.id,
        viaApp: true,
      });
  const result = await consolidateOrg(context, org.id);
  expect([result.merged, result.proposals]).toEqual([7, 0]);
  const rows = await db.select().from(contextItems).where(eq(contextItems.status, "active"));
  expect(rows.map((r) => r.recurrence).sort()).toEqual([1, 2, 7]);
  for (const r of rows) {
    expect([r.trust, r.verified, r.agentId, r.proposedAt]).toEqual(["high", false, agent.id, null]);
    expect(r.evidence.map((e) => [e.type, e.ref])).toEqual([["app", owner.id]]);
  }
});

async function otherAgent({ db, owner, org, credential }: Pick<Fixture, "db" | "owner" | "org" | "credential">) {
  const ops = await createAgent(
    db,
    owner.id,
    org.id,
    { name: "Ops", handle: "ops", role: "Ops", instructions: "", credentialId: credential.id },
    { model: "claude-sonnet-5-5" },
  );
  if (!ops) throw Error("missing agent");
  return ops.id;
}

test("a26c69f91a: cross-agent sharing needs equal channel sets and rechecks them before archiving", async () => {
  const { org, db, context, agent, credential, owner } = await setup();
  const other = await otherAgent({ db, owner, org, credential });
  const a = crypto.randomUUID(),
    b = crypto.randomUUID();
  const sets = [[], [a], [b], [a, b], [b, a], [b, a, a]];
  const shared: string[] = [];
  const rows = sets.flatMap((left, i) =>
    sets.flatMap((right, j) => {
      const subject = `topic${i}x${j}`;
      if (i + j && new Set(left).size === new Set(right).size && left.every((id) => right.includes(id)))
        shared.push(subject);
      return [left, right].map((channelIds, k) => ({
        ...note(org.id, subject),
        kind: "lesson" as const,
        agentId: k ? other : agent.id,
        channelIds,
      }));
    }),
  );
  await db.insert(contextItems).values(rows);
  const guarded = beforeWrite(db, () =>
    db
      .update(contextItems)
      .set({ channelIds: [a] })
      .where(eq(contextItems.id, rows[0]?.id ?? "")),
  );
  expect(await shareAcrossAgents({ ...context, db: guarded }, org.id)).toBe(shared.length);
  const active = await db.select().from(contextItems).where(eq(contextItems.status, "active"));
  expect(
    active
      .filter((r) => !r.agentId)
      .map((r) => r.subjectKey)
      .sort(),
  ).toEqual(shared.sort());
  expect(active.filter((r) => r.agentId)).toHaveLength(rows.length - 2 * shared.length);
});

test("stable ties, overlapping evidence and sources, weakest trust and a single job per changed row across batches", async () => {
  const { org, db, context } = await setup();
  const sizes = [1, 2, 3, 7, 17, 511, ...Array(128).fill(4)] as number[];
  const groups = sizes.map((n, g) => {
    const ids = Array.from({ length: n }, () => crypto.randomUUID()).sort();
    return ids.map((id, i) => ({
      ...note(org.id, `group${g}`),
      id,
      sourceIds: [ids[0] ?? id, id],
      recurrence: i + 1,
      trust: g % 3 === 0 && i === n - 1 ? ("low" as const) : ("high" as const),
      verified: true,
      confidence: (i % 5) / 8,
      relevance: ((n - i) % 4) / 4,
      evidence: [
        { type: "human" as const, ref: "same", at: new Date(at.getTime() + i).toISOString() },
        { type: "agent" as const, ref: id, at: at.toISOString() },
      ],
    }));
  });
  await db.insert(contextItems).values(groups.flat().reverse());
  const { result, queries } = await countQueries(() => consolidateOrg(context, org.id, now));
  expect(result.merged).toBe(groups.flat().length - groups.length);
  const current = new Map((await db.select().from(contextItems)).map((r) => [r.id, r]));
  const changed: string[] = [];
  for (const group of groups) {
    const [first, ...rest] = group;
    if (!first || !rest.length) continue;
    const keep = current.get(first.id);
    const ids = group.map((r) => r.id);
    changed.push(...ids);
    expect(keep?.sourceIds).toEqual(ids);
    expect(keep?.evidence).toEqual([...first.evidence.slice(0, 1), ...group.flatMap((r) => r.evidence.slice(1))]);
    expect(keep?.recurrence).toBe((group.length * (group.length + 1)) / 2);
    expect(keep?.confidence).toBe(Math.max(...group.map((r) => r.confidence)));
    expect(keep?.relevance).toBe(Math.max(...group.map((r) => r.relevance)));
    const high = group.every((r) => r.trust === "high");
    expect([keep?.trust, keep?.verified]).toEqual([high ? "high" : "low", high]);
    for (const r of rest)
      expect([current.get(r.id)?.status, current.get(r.id)?.supersededBy]).toEqual(["archived", first.id]);
  }
  const jobs = await db.select().from(outbox).where(eq(outbox.kind, "search.index"));
  expect(jobs).toHaveLength(changed.length);
  expect(jobs.map((j) => (j.payload as { sourceId: string }).sourceId).sort()).toEqual(changed.sort());
  expect(queries).toBeLessThan(35);
  expect((await consolidateOrg(context, org.id, now)).merged).toBe(0);
}, 60000);

test("c95ec2a877 77fdc1ca63: archive only stale skills without edits, live routines, person rules or another active user", async () => {
  const f = await setup();
  const { org, db, agent, context } = f;
  const other = await otherAgent(f);
  const cutoff = now.getTime() - SKILL_ARCHIVE_AFTER_DAYS * 86400000;
  const past = new Date(cutoff - 1);
  const signals = [
    {},
    { updatedAt: new Date(cutoff) },
    { lastUsedAt: new Date(cutoff) },
    { locked: true },
    { createdByUserId: f.owner.id },
    { defaultForNewAgents: true },
    { metadata: { source: "person-rule" } },
    { metadata: { personRules: true } },
    { metadata: { personRules: "true" } },
  ];
  const archive: string[] = [];
  const data = signals.flatMap((signal, i) =>
    ["owner", "disabled", "enabled"].flatMap((use, j) =>
      ["absent", "inactive", "deleted", "active"].map((routine, k) => {
        const slug = `run-${i}-${j}-${k}`;
        const id = crypto.randomUUID();
        if ((i === 0 || i === 8) && use !== "enabled" && routine !== "active") archive.push(id);
        return {
          skill: {
            orgId: org.id,
            id,
            slug,
            name: slug,
            source: "manual",
            description: slug,
            body: slug,
            origin: "agent",
            ownerAgentId: agent.id,
            createdAt: past,
            updatedAt: past,
            ...signal,
          },
          install: {
            orgId: org.id,
            skillId: id,
            agentId: use === "owner" ? agent.id : other,
            enabled: use !== "disabled",
          },
          routine:
            routine === "absent"
              ? []
              : [
                  {
                    orgId: org.id,
                    agentId: agent.id,
                    name: slug,
                    prompt: `Use [${slug}] today`,
                    target: { type: "dm" },
                    triggerType: "schedule",
                    active: routine !== "inactive",
                    deletedAt: routine === "deleted" ? past : null,
                  },
                ],
        };
      }),
    ),
  );
  await db.insert(schema.skills).values(data.map((x) => x.skill));
  await db.insert(schema.agentSkills).values(data.map((x) => x.install));
  await db.insert(schema.routines).values(data.flatMap((x) => x.routine));
  const { result, queries } = await countQueries(() => decayAgentSkills(context, org.id, now));
  expect(result).toBe(archive.length);
  const stored = await db.select().from(schema.skills).where(eq(schema.skills.orgId, org.id));
  expect(
    stored
      .filter((s) => s.deletedAt)
      .map((s) => s.id)
      .sort(),
  ).toEqual(archive.sort());
  expect(await decayAgentSkills(context, org.id, now)).toBe(0);
  expect(queries).toBe(1);
});

test("routine names cannot span prompts, and literal slugs remain case sensitive", async () => {
  const { db, org, agent, context } = await setup();
  const past = new Date(now.getTime() - (SKILL_ARCHIVE_AFTER_DAYS + 1) * 86_400_000);
  const slugs = ["rotate-logs", "logs-rotate", "ROTATE", "logs", "rotate", "café", "deploy"];
  await db.insert(schema.skills).values(
    slugs.map((slug) => ({
      orgId: org.id,
      slug,
      name: slug,
      source: "manual",
      description: slug,
      body: slug,
      origin: "agent",
      ownerAgentId: agent.id,
      createdAt: past,
      updatedAt: past,
    })),
  );
  const prompts = ["rotate-", "logs", "-rotate", "☕ café", "redeploying"];
  await db.insert(schema.routines).values(
    prompts.map((prompt) => ({
      orgId: org.id,
      agentId: agent.id,
      name: prompt,
      prompt,
      target: { type: "dm" },
      triggerType: "schedule",
    })),
  );
  const gone = slugs.filter((slug) => !prompts.some((p) => p.includes(slug)));
  expect(await decayAgentSkills(context, org.id, now)).toBe(gone.length);
  const stored = await db.select().from(schema.skills).where(eq(schema.skills.orgId, org.id));
  expect(
    stored
      .filter((s) => s.deletedAt)
      .map((s) => s.slug)
      .sort(),
  ).toEqual(gone.sort());
});
