import { afterEach, expect, test } from "bun:test";
import { orgTopic } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  applyImport,
  copyImportedFile,
  ForbiddenError,
  IMPORT_LIMITS,
  loadImportState,
  MAX_ACTIVE_ROUTINES,
  type MigrationBundle,
  planImport,
  setAgentSkills,
  ValidationError,
} from "../src";
import { addMember, type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const empty = (): MigrationBundle => ({
  format: "dougbot.bundle",
  version: 1,
  source: { app: "agenteschat", ref: "dougbot:desk", name: "Team", files: [] },
  agents: [],
  skills: [],
  channels: [],
  notes: [],
  routines: [],
  leftOut: [],
  todo: [],
});
const apply = (f: Fixture, bundle: MigrationBundle, pick?: string[], dryRun = false) =>
  applyImport(
    { ...f.artifactDeps, pubsub: f.pubsub },
    f.owner.id,
    f.org.id,
    { bundle, pick, dryRun },
    { model: "claude-sonnet-5-5" },
  );
const bot = (key: string, name: string) => ({
  key,
  name,
  handle: key,
  role: "",
  instructions: "Assist",
  model: null,
  skills: [],
  appearance: {},
});

test("b4a06b88b1 explicit handles precede generated ones and picking a subset preserves every suffix", () => {
  for (const name of ["André", "Team Alpha", "A".repeat(32)]) {
    const base = name === "André" ? "andre" : name === "Team Alpha" ? "teamalpha" : "a".repeat(32);
    const agents = Array.from({ length: 6 }, (_, i) => bot(`agent-0000000${i}-1234-1234`, name));
    agents.push(bot(base, "Explicit"));
    for (const prefix of [0, 1, 8, 98]) {
      const suffix = (n: number) => `${base.slice(0, 31 - String(n).length)}-${n}`;
      const handles = new Set(Array.from({ length: prefix }, (_, i) => suffix(i + 2)));
      const state = { handles, made: new Map(), skills: new Map(), channels: new Map(), now: new Date() };
      const bundle = { ...empty(), agents };
      const keys = agents.map((a) => `agent:${a.key}`);
      for (let bits = 0; bits < 128; bits++) {
        const picked = (_: unknown, i: number) => Boolean(bits & (1 << i));
        const plan = planImport({ bundle, pick: keys.filter(picked), dryRun: true }, state);
        expect(plan.items.map((row) => row.renamedTo)).toEqual(
          agents.map((_, i) => (i === 6 ? undefined : suffix(i + 2 + prefix))).filter(picked),
        );
      }
    }
  }
});

test("rejected and dry-run chunks leave legacy rows untouched, accepted chunks migrate once", async () => {
  const f = await setup();
  const bundle = empty();
  await f.db.insert(schema.importItems).values({
    orgId: f.org.id,
    createdByUserId: f.owner.id,
    sourceApp: bundle.source.app,
    sourceRef: "agenteschat:desk",
    key: "one",
    kind: "agent",
    targetId: f.agent.id,
    hash: "previous",
  });
  const rows = () => f.db.select().from(schema.importItems);
  const before = await rows();
  for (const n of [1, 2, 17]) {
    bundle.notes = Array.from({ length: IMPORT_LIMITS.perApply + n }, (_, i) => ({
      key: `n:${i}`,
      agent: "one",
      kind: "fact",
      content: `Note ${i}`,
    }));
    expect((await apply(f, bundle, undefined, true)).items).toHaveLength(bundle.notes.length);
    await expect(apply(f, bundle)).rejects.toThrow(ValidationError);
    expect(await rows()).toEqual(before);
  }
  const keys = ["note:n:0", "note:n:4", "note:n:7"];
  expect((await apply(f, bundle, keys)).items.map((i) => i.action)).toEqual(keys.map(() => "create"));
  expect((await rows()).every((row) => row.sourceRef === bundle.source.ref)).toBe(true);
  const all = await loadImportState(f.db, f.owner.id, f.org.id, bundle.source);
  for (let mask = 0; mask < 8; mask++) {
    const pick = keys.filter((_, i) => mask & (1 << i));
    const sliced = await loadImportState(f.db, f.owner.id, f.org.id, bundle.source, all.now, pick);
    expect([...sliced.made.keys()].sort()).toEqual(["agent:one", ...pick]);
    const input = { bundle, pick, dryRun: true };
    expect(planImport(input, sliced)).toEqual(planImport(input, all));
  }
});

test("e28d278883 206c888d3e imported agents and channels announce creation, excess routines arrive paused and stay paused", async () => {
  const f = await setup();
  const events: string[] = [];
  f.pubsub.subscribe(orgTopic(f.org.id), (e) => {
    if (e.type === "org.broadcast") events.push((e.event as { type: string }).type);
  });
  const bundle = empty();
  bundle.agents = [bot("sales", "Sales"), bot("support", "Support")];
  bundle.channels = bundle.agents.map((a) => ({
    key: a.key,
    name: a.key,
    topic: "",
    agents: [{ key: a.key, autoReply: true }],
  }));
  bundle.routines = bundle.agents.flatMap((agent, j) =>
    Array.from({ length: MAX_ACTIVE_ROUTINES + 1 + j }, (_, i) => ({
      key: `${agent.key}:${i}`,
      name: `Review ${i}`,
      agent: agent.key,
      prompt: "Review",
      channel: agent.key,
      trigger: { cron: "0 9 * * *", timezone: "UTC" },
    })),
  );
  const { items } = await apply(f, bundle);
  for (const type of ["agents.changed", "channels.changed"]) expect(events).toContain(type);
  const rows = new Map((await f.db.select().from(schema.routines)).map((r) => [r.id, r]));
  const planned = items.filter((i) => i.kind === "routine");
  expect(planned).toHaveLength(bundle.routines.length);
  for (const item of planned) {
    const paused = Number(item.key.split(":")[1]) >= MAX_ACTIVE_ROUTINES;
    expect(item.action).toBe("create");
    expect(item.reason).toBe(paused ? "too_many_routines" : undefined);
    const row = rows.get(item.targetId ?? "");
    expect(row?.active).toBe(!paused);
    expect(row?.nextRunAt === null).toBe(paused);
  }
  expect((await apply(f, bundle)).items.every((i) => i.action === "unchanged")).toBe(true);
});

test("746bbb84b3 6ac547e0c1 repeated files match only the same agent's full path across folder renames", async () => {
  const f = await setup();
  const copy = (path: string, agentId = f.agent.id) =>
    copyImportedFile(f.artifactDeps, f.owner.id, f.org.id, {
      agentId,
      path,
      name: "plan.md",
      bytes: new TextEncoder().encode("Hello"),
    });
  const paths = ["x/y/z/plan.md", "y/z/plan.md", "z/plan.md", "plan.md", "📚/plan.md", "é/plan.md"];
  const other = (await apply(f, { ...empty(), agents: [bot("another", f.agent.name)] })).items[0]?.targetId;
  if (!other || other === f.agent.id) throw new Error("Expected a second agent with the same name");
  const saved = new Map<string, string>();
  for (const path of paths) {
    const row = await copy(path);
    expect(row.status).toBe("created");
    saved.set(path, row.artifactId);
    const twin = await copy(path, other);
    expect(twin.status).toBe("created");
    expect(twin.artifactId).not.toBe(row.artifactId);
    expect(await copy(path, other)).toMatchObject({ status: "exists", artifactId: twin.artifactId });
  }
  for (const name of ["Support", "Equipe São Paulo", "📚 Team"]) {
    await f.db.update(schema.agents).set({ name }).where(eq(schema.agents.id, f.agent.id));
    for (const path of paths) expect(await copy(path)).toMatchObject({ status: "exists", artifactId: saved.get(path) });
  }
});

test("one skill upsert per nonempty batch keeps the last value and validates the whole requested sequence", async () => {
  const { db, org, agent, owner } = await setup();
  const member = await addMember(db, org.id, "member");
  const rows = await db
    .insert(schema.skills)
    .values(
      Array.from({ length: 101 }, (_, i) => ({
        orgId: org.id,
        slug: `batch-${i}`,
        name: `batch-${i}`,
        description: "Test",
        body: "Body",
        source: "manual",
        ownerUserId: i === 100 ? member.id : null,
      })),
    )
    .returning({ id: schema.skills.id, owner: schema.skills.ownerUserId });
  const team = rows.filter((s) => !s.owner);
  const personal = rows.find((s) => s.owner)?.id ?? "";
  const expected = new Map<string, boolean>();
  const save = (input: { skillId: string; enabled: boolean }[]) =>
    setAgentSkills(db, owner.id, org.id, agent.id, input);
  for (const n of [0, 1, 10, 31, 32, 100]) {
    const batch = team
      .slice(0, n)
      .flatMap(({ id }, i) => [false, true, i % 3 === 0].map((enabled) => ({ skillId: id, enabled })));
    for (const change of batch) expected.set(change.skillId, change.enabled);
    const sql = await statementsDuring(async () => {
      const result = await save(batch);
      for (const row of result) if (expected.has(row.id)) expect(expected.get(row.id)).toBe(row.enabled);
    });
    expect(sql.filter((s) => /insert into "agent_skills"/i.test(s))).toHaveLength(n ? 1 : 0);
    const audit = await db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.action, "agent.skills_changed"), eq(schema.auditLog.targetId, agent.id)));
    expect(audit.map((a) => a.details.skills)).toContainEqual(batch);
  }
  const read = () => db.select().from(schema.agentSkills).where(eq(schema.agentSkills.agentId, agent.id));
  const before = await read();
  for (const enabled of [
    [true, false],
    [false, true],
    [false, true, false],
  ]) {
    await expect(
      save([
        { skillId: team[0]?.id ?? "", enabled: false },
        ...enabled.map((value) => ({ skillId: personal, enabled: value })),
      ]),
    ).rejects.toThrow(ForbiddenError);
    expect(await read()).toEqual(before);
  }
});
