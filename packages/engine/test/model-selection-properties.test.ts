import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { OPENCODE_FREE_MODELS } from "@dougbot/providers/plans";
import {
  brainOptions,
  candidateMachines,
  createCredential,
  createOrganization,
  getAgentBrain,
  getAiCockpit,
  listAiAccounts,
  removeMember,
  revokeCredential,
  updateAgent,
} from "../src";
import { apiFailureKey, forgetModelLimit, noteModelLimit, planLimitOf, storedPlanUsage } from "../src/brains/select";
import { forgetFreeLimits, freeModelsOn, nextFreeModel } from "../src/free-model-rotation";
import { forgetSpentModels, noteSpentModel } from "../src/model-quota";
import { settlePlansOfOwners } from "../src/plan-access";
import { paysExtraUsage } from "../src/usage-pause";
import { addMember, addUser, setupEach } from "./fixtures";
import { LINUX_RUNNER, pairMachine } from "./machine-fixtures";

const setup = setupEach(afterEach);

test("f73410e1a7: both pickers ignore late refusals after revocation, even for a replacement with the same label and hint", async () => {
  const f = await setup();
  const { db, owner, org, agent, credential, keyWrapper } = f;
  const replacement = await createCredential(db, keyWrapper, owner.id, org.id, {
    provider: "anthropic",
    label: credential.label,
    apiKey: `test-replacement-${credential.keyHint}`,
  });
  const other = await createCredential(db, keyWrapper, owner.id, org.id, {
    provider: "openai",
    label: "Other",
    apiKey: "test-other-provider",
  });
  const keys = [credential.id, replacement.id];
  try {
    for (const [revoked, key] of [null, ...keys].entries()) {
      if (key) await revokeCredential(db, owner.id, org.id, key);
      const live = keys.slice(revoked);
      for (let mask = 0; mask < 8; mask++) {
        forgetSpentModels(org.id);
        const refused = [...keys, null].filter((_, i) => mask & (1 << i));
        for (const id of refused) noteSpentModel(apiFailureKey(org.id, id, agent.model), { status: 404 });
        const hidden = (live.length ? live : [null]).every((id) => refused.includes(id));
        const settings = await getAgentBrain(f, owner.id, org.id, agent.id);
        const cockpit = await getAiCockpit(f, owner.id, org.id);
        for (const view of [settings, cockpit]) {
          expect(view.keys?.map((k) => k.id).sort()).toEqual([...live, other.id].sort());
          expect(view.lackedModels ?? [], JSON.stringify({ revoked, mask })).toEqual(hidden ? [agent.model] : []);
        }
      }
    }
    expect(f.provider.calls).toHaveLength(0);
    expect(f.openaiProvider.calls).toHaveLength(0);
  } finally {
    forgetSpentModels(org.id);
  }
});

test("73e6b3d656: after a restart, each saved free model renewal or successful retry reopens only its own account", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const { machineId } = await pairMachine(f, owner.id, org.id);
  const now = Date.UTC(2026, 11, 31, 23, 59, 59);
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const models = OPENCODE_FREE_MODELS.slice(0, 3);
  await db
    .update(schema.machines)
    .set({
      executors: { opencode: { version: "2", models }, detectedAt: iso(0) },
    })
    .where(eq(schema.machines.id, machineId));
  const listed = await freeModelsOn(db, org.id, machineId);
  expect(listed).toEqual(models);
  const account = async (label: string) => {
    const id = crypto.randomUUID();
    await db.insert(schema.machineAccounts).values({
      orgId: org.id,
      machineId,
      id,
      kind: "opencode",
      provider: "zen",
      label,
      createdBy: owner.id,
    });
    return id;
  };
  const read = (id: string) => storedPlanUsage(db, org.id, machineId, "opencode", id);
  const other = await account("Other");
  for (const model of listed) await noteModelLimit(db, org.id, other, model.id, { until: iso(3000) }, now);
  const before = await read(other);
  expect(Object.keys(before?.models ?? {})).toHaveLength(models.length);
  for (const first of listed) {
    const id = await account(first.label);
    try {
      for (const model of listed) {
        await noteModelLimit(db, org.id, id, model.id, { until: iso(model === first ? 1000 : 2000) }, now);
      }
      const saved = await read(id);
      for (const from of listed.filter((m) => m !== first)) {
        forgetFreeLimits(machineId, id);
        expect(nextFreeModel(machineId, id, from.id, listed, now, saved)).toBeNull();
        for (const { id: model } of listed) {
          expect(planLimitOf(machineId, "opencode", id, saved, now + 999, model)).toEqual({ until: now + 1000 });
        }
        expect(nextFreeModel(machineId, id, from.id, listed, now + 1000, saved)).toEqual(first);
      }
      expect(await forgetModelLimit(db, org.id, id, first.id)).toBe(true);
      const reopened = await read(id);
      expect(await read(other)).toEqual(before);
      for (const from of listed.filter((m) => m !== first)) {
        expect(nextFreeModel(machineId, id, from.id, listed, now, reopened)).toEqual(first);
      }
    } finally {
      forgetFreeLimits(machineId, id);
    }
  }
});

test("259ce79e46 1e33ba349d: an inherited agent stops borrowing precisely when its plan belongs to the heir", async () => {
  const f = await setup();
  const { db, owner, org, agent } = f;
  const lender = await addMember(db, org.id, "member", "lender");
  const { machineId } = await pairMachine(f, owner.id, org.id);
  for (const createdBy of [lender.id, owner.id]) {
    const departing = await addMember(db, org.id, "member", createdBy === owner.id ? "lia" : "dan");
    const id = crypto.randomUUID();
    await db.insert(schema.machineAccounts).values({
      id,
      orgId: org.id,
      machineId,
      createdBy,
      kind: "codex",
      label: "Team",
      shared: true,
      serves: "everyone",
    });
    await db
      .update(schema.agents)
      .set({ ownerUserId: departing.id, machineId, brain: "codex", brainAccountId: id, brainAccountLentBy: createdBy })
      .where(eq(schema.agents.id, agent.id));
    await removeMember(db, owner.id, org.id, departing.id, { pubsub: f.pubsub });
    const [row] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    if (!row) throw Error("missing inherited agent");
    const own = createdBy === owner.id;
    expect(row).toMatchObject({
      ownerUserId: owner.id,
      brain: "codex",
      brainAccountId: id,
      brainAccountLentBy: own ? null : createdBy,
    });
    expect(paysExtraUsage(row)).toBe(own);
  }
});

test("259ce79e46: a matching account id elsewhere cannot change who lent a plan on single or bulk handover", async () => {
  const f = await setup();
  const { db, owner, org, agent } = f;
  const peer = await addMember(db, org.id, "member");
  const outside = await addUser(db, "outside");
  const { organization: other } = await createOrganization(db, outside.id, { name: "Other" });
  const here = await pairMachine(f, owner.id, org.id);
  const there = await pairMachine(f, outside.id, other.id);
  for (const foreignFirst of [true, false]) {
    const id = crypto.randomUUID();
    const account = { id, kind: "codex", label: "Plan", shared: true, serves: "everyone" };
    const local = { ...account, orgId: org.id, machineId: here.machineId, createdBy: owner.id };
    const foreign = { ...account, orgId: other.id, machineId: there.machineId, createdBy: outside.id };
    await db.insert(schema.machineAccounts).values(foreignFirst ? [foreign, local] : [local, foreign]);
    for (const ownerUserId of [owner.id, peer.id, null]) {
      await db
        .update(schema.agents)
        .set({
          machineId: here.machineId,
          brain: "codex",
          brainAccountId: id,
          brainAccountLentBy: null,
          ownerUserId: ownerUserId === owner.id ? null : owner.id,
        })
        .where(eq(schema.agents.id, agent.id));
      const saved = await updateAgent(db, owner.id, org.id, agent.id, { ownerUserId });
      const expected = {
        brain: "codex",
        brainAccountId: id,
        brainAccountLentBy: ownerUserId === owner.id ? null : owner.id,
      };
      expect(saved).toMatchObject(expected);
      await db.update(schema.agents).set({ brainAccountLentBy: null }).where(eq(schema.agents.id, agent.id));
      expect(await settlePlansOfOwners(db, org.id, [agent.id], owner.id)).toEqual([]);
      const [bulk] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
      expect(bulk).toMatchObject(expected);
    }
  }
});

test("9dd985b32c: every cockpit agent follows live CLI switches without reconnecting or extra queries per agent", async () => {
  const f = await setup();
  const { db, owner, org } = f;
  const { machineId } = await pairMachine(f, owner.id, org.id, LINUX_RUNNER);
  const view = () => countQueries(() => getAiCockpit(f, owner.id, org.id));
  const initial = await view();
  await db.insert(schema.agents).values(
    Array.from({ length: 12 }, (_, i) => ({
      orgId: org.id,
      handle: `cli-${i}`,
      name: `CLI ${i}`,
      model: "test",
      machineId: i % 3 === 0 ? null : machineId,
    })),
  );
  for (const mask of [0, 1, 3, 2, 0]) {
    const claude = !!(mask & 1),
      codex = !!(mask & 2);
    const [row] = await db
      .update(schema.machines)
      .set({
        executors: { claude: { version: "2" }, codex: { version: "0.170.0" }, detectedAt: "2026-01-01T00:00:00Z" },
        access: { folders: [], tools: { commands: false, claude, codex } },
      })
      .where(eq(schema.machines.id, machineId))
      .returning();
    if (!row) throw Error("missing paired machine");
    const { result, queries } = await view();
    expect(queries).toBe(initial.queries);
    const accounts = await listAiAccounts(f, owner.id, org.id);
    expect(result.computers).toEqual(accounts.computers);
    expect(result.accounts).toEqual(accounts.accounts);
    expect(result.machines).toEqual(await candidateMachines(db, owner.id, org.id, true, null));
    const agents = result.agents.filter((a) => a.handle.startsWith("cli-"));
    expect(agents).toHaveLength(12);
    for (const a of agents) {
      const connected = Number(a.handle.slice(4)) % 3 !== 0;
      expect(a.options).toEqual(brainOptions(connected ? row : null));
      expect(a.options.slice(1, 3).map((o) => o.available)).toEqual([connected && claude, connected && codex]);
    }
  }
  // Membership, agents, machines, credentials, routine totals and accounts (none configured).
  expect(initial.queries).toBeLessThanOrEqual(6);
});
