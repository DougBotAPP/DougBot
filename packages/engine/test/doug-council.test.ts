import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  COUNCIL_JOB,
  cancelCouncil,
  councilModel,
  createAgent,
  createCredential,
  createOrganization,
  drainOutbox,
  getCouncilBoard,
  startCouncil,
} from "../src";
import { runCouncil } from "../src/doug-council-run";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
const answer = (text: string) => ({ chunks: [JSON.stringify({ answer: text })] });
const summary = (disagreement = "") => ({
  chunks: [
    JSON.stringify({
      agreement: "Keep a reserve",
      disagreement,
      conclusion: "Test with a small launch",
      revisit: disagreement ? [1, 2] : [],
    }),
  ],
});
const question = "Should we launch?";
async function panel(across = false): Promise<{
  question: string;
  shareOpinions: boolean;
  members: [{ orgId: string; agentId: string; model: string }, { orgId: string; agentId: string; model: string }];
}> {
  const { db, keyWrapper, owner, org, agent } = f;
  const second = across
    ? (await createOrganization(db, owner.id, { name: "Private workspace", context: "PRIVATE-CONTEXT" })).organization
    : org;
  const key = across
    ? await createCredential(db, keyWrapper, owner.id, second.id, {
        provider: "anthropic",
        label: "second",
        apiKey: "sk-ant-fake",
      })
    : f.credential;
  const reviewer = await createAgent(
    db,
    owner.id,
    second.id,
    {
      name: "Unique name",
      handle: "reviewer",
      role: "Finance",
      instructions: "PRIVATE-INSTRUCTIONS",
      credentialId: key.id,
    },
    { model: "claude-sonnet-5-5" },
  );
  return {
    question,
    shareOpinions: across,
    members: [
      { agentId: agent.id, orgId: org.id, model: councilModel(agent) ?? "" },
      { agentId: reviewer.id, orgId: second.id, model: councilModel(reviewer) ?? "" },
    ],
  };
}

test("a private cross-workspace council needs explicit consent, uses anonymous independent inputs, and debates just once", async () => {
  f = await setup({
    reply: (req, n) => {
      const data = JSON.parse(String(req.messages[0]?.content));
      if (data.yourNumber) return answer("Updated after review");
      if (data.opinions)
        return summary(data.opinions.some((x: { revision: string | null }) => x.revision) ? "" : "Timing");
      return answer(`Perspective ${n}`);
    },
  });
  const input = await panel(true);
  const { db, owner, provider } = f;
  const other = await addMember(db, f.org.id, "member", "bia");
  await expect(startCouncil({ db }, owner.id, { ...input, shareOpinions: false })).rejects.toThrow();
  await expect(startCouncil({ db }, other.id, input)).rejects.toThrow();
  await expect(
    startCouncil({ db }, owner.id, { ...input, members: [input.members[0], input.members[0]] }),
  ).rejects.toThrow();
  const ticket = await startCouncil({ db }, owner.id, input);
  expect(ticket.status).toBe("queued");
  expect(provider.calls).toHaveLength(0);
  await expect(startCouncil({ db }, owner.id, input)).rejects.toThrow();
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, COUNCIL_JOB));
  expect(jobs.map((j) => j.payload)).toEqual([{ councilId: ticket.id }]);
  await expect(cancelCouncil({ db }, other.id, ticket.id)).rejects.toThrow();
  await drainOutbox(db, f.handlers);
  const [result] = (await getCouncilBoard({ db }, owner.id)).councils;
  expect(result).toMatchObject({ status: "done", conclusion: "Test with a small launch", disagreement: null });
  expect(result?.members.map((m) => m.revision)).toEqual(["Updated after review", "Updated after review"]);
  expect((await getCouncilBoard({ db }, other.id)).councils).toHaveLength(0);
  expect(provider.calls).toHaveLength(6);
  for (const [i, c] of provider.calls.entries()) {
    const raw = JSON.stringify(c.request);
    expect(raw).not.toContain("PRIVATE-");
    expect(raw).not.toContain("Unique name");
    expect(raw).not.toContain("Private workspace");
    expect(raw).not.toContain("Acme builds rockets");
    expect(raw).not.toContain(owner.id);
    expect(raw).not.toContain(f.org.id);
    expect(c.request.tools ?? []).toHaveLength(0);
    if (i < 2) expect(raw).not.toContain("Perspective ");
  }
  await runCouncil(f, f.org.id, ticket.id);
  expect(provider.calls).toHaveLength(6);
  await db
    .delete(schema.organizationMembers)
    .where(
      and(
        eq(schema.organizationMembers.userId, owner.id),
        eq(schema.organizationMembers.orgId, input.members[1].orgId),
      ),
    );
  expect((await getCouncilBoard({ db }, owner.id)).councils).toHaveLength(0);
});

test("agreement stops early, moderator goes first, no linked chat, and a bad answer is not consensus", async () => {
  f = await setup({ reply: (_req, n) => (n === 3 ? summary() : n === 5 ? { chunks: ["not JSON"] } : answer("Ok")) });
  const { db, owner, org } = f;
  const input = await panel();
  const count = async () => (await db.select({ id: schema.messages.id }).from(schema.messages)).length;
  const before = await count();
  const first = await startCouncil({ db }, owner.id, input);
  await runCouncil(f, org.id, first.id);
  expect(f.provider.calls).toHaveLength(3);
  const second = await startCouncil({ db }, owner.id, input);
  await runCouncil(f, org.id, second.id);
  expect(f.provider.calls).toHaveLength(5);
  const history = (await getCouncilBoard({ db }, owner.id)).councils;
  expect(history.map((r) => r.status)).toEqual(["partial", "done"]);
  expect(history[0]?.conclusion).toBeNull();
  expect(await count()).toBe(before);
});

test("queued cancellation, seat revocation and stale job recovery spend no tokens", async () => {
  f = await setup();
  const { db, owner, org } = f;
  const input = await panel();
  const first = await startCouncil({ db }, owner.id, input);
  expect((await cancelCouncil({ db }, owner.id, first.id)).status).toBe("cancelled");
  await runCouncil(f, org.id, first.id);
  await startCouncil({ db }, owner.id, input);
  const later = () => new Date(Date.now() + 300000);
  expect((await getCouncilBoard({ db, now: later }, owner.id)).councils[0]?.status).toBe("failed");
  const third = await startCouncil({ db, now: later }, owner.id, input);
  await db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, input.members[1].agentId));
  await runCouncil(f, org.id, third.id);
  expect(f.provider.calls).toHaveLength(0);
  expect((await getCouncilBoard({ db }, owner.id)).councils).toHaveLength(0);
});

test("the first opinion appears while another model is busy, cancellation keeps it and rejects late writes", async () => {
  const ready = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  f = await setup({
    reply: (_req, n) => {
      if (n === 1) return answer("First");
      ready.resolve();
      return { ...answer("Late"), before: finish.promise };
    },
  });
  const { db, owner, org } = f;
  const ticket = await startCouncil({ db }, owner.id, await panel());
  const running = runCouncil(f, org.id, ticket.id);
  try {
    await Promise.race([ready.promise, running]);
    const read = async () => (await getCouncilBoard({ db }, owner.id)).councils[0];
    let active = await read();
    const deadline = Date.now() + 3000;
    while (!active?.members.some((m) => m.answer) && Date.now() < deadline) {
      await Bun.sleep(10);
      active = await read();
    }
    expect(active?.status).toBe("running");
    expect(active?.members.map((m) => m.answer).filter(Boolean)).toEqual(["First"]);
    await cancelCouncil({ db }, owner.id, ticket.id);
  } finally {
    finish.resolve();
    await running;
  }
  const [cancelled] = (await getCouncilBoard({ db }, owner.id)).councils;
  expect(cancelled?.status).toBe("cancelled");
  expect(cancelled?.members.map((m) => m.answer).filter(Boolean)).toEqual(["First"]);
  expect(f.provider.calls).toHaveLength(2);
});

test("an account losing access can stop its job but cannot retrieve any of the report by cancelling", async () => {
  f = await setup();
  const { db, owner, org } = f;
  const input = await panel(true);
  const ticket = await startCouncil({ db }, owner.id, input);
  await db
    .delete(schema.organizationMembers)
    .where(
      and(
        eq(schema.organizationMembers.userId, owner.id),
        eq(schema.organizationMembers.orgId, input.members[1].orgId),
      ),
    );
  await expect(cancelCouncil({ db }, owner.id, ticket.id)).rejects.toThrow();
  await runCouncil(f, org.id, ticket.id);
  const [record] = await db.select().from(schema.dougCouncils).where(eq(schema.dougCouncils.id, ticket.id));
  expect(record?.status).toBe("cancelled");
  expect(f.provider.calls).toHaveLength(0);
  expect((await getCouncilBoard({ db }, owner.id)).councils).toEqual([]);
});

test("in a three-agent council only dissenting authors revisit, a plan has no tools and its own perspective", async () => {
  f = await setup({
    reply: (req) => {
      const data = JSON.parse(String(req.messages[0]?.content));
      if (data.yourNumber) return answer("Changed");
      if (data.opinions)
        return summary(data.opinions.some((x: { revision: string | null }) => x.revision) ? "" : "Timing");
      return answer("Perspective");
    },
  });
  const { db, owner, org, pubsub } = f;
  const input = await panel();
  const { machineId } = await pairMachine({ db, pubsub }, owner.id, org.id, { name: "Laptop", exec: true });
  const extra = await createAgent(
    db,
    owner.id,
    org.id,
    {
      name: "Operations",
      handle: "operations",
      role: "Logistics",
      instructions: "PRIVATE-INSTRUCTIONS",
      credentialId: f.credential.id,
    },
    { model: "claude-sonnet-5-5" },
  );
  await db
    .update(schema.agents)
    .set({ brain: "codex", machineId, ownerUserId: owner.id })
    .where(eq(schema.agents.id, extra.id));
  const asked: Record<string, unknown>[] = [];
  const machines = {
    status: async () => ({ online: true, paused: false, execAllowed: true, access: { tools: { codex: true } } }),
    call: async (_id: string, request: Record<string, unknown>, opts: { signal?: AbortSignal }) => {
      asked.push(request);
      if (!opts.signal) throw new Error("Missing cancellation");
      return { json: { answer: "Ready" }, usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 } };
    },
  } as unknown as NonNullable<Parameters<typeof runCouncil>[0]["machines"]>;
  const ticket = await startCouncil({ db }, owner.id, {
    ...input,
    members: [...input.members, { orgId: org.id, agentId: extra.id, model: "Codex" }],
  });
  await runCouncil({ ...f, machines }, org.id, ticket.id);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ op: "brain.route", kind: "codex" });
  expect(JSON.parse(String(asked[0]?.prompt))).toEqual({ question, role: "Logistics" });
  expect(JSON.stringify(asked)).not.toContain("PRIVATE-INSTRUCTIONS");
  expect(f.provider.calls).toHaveLength(6);
  const [council] = (await getCouncilBoard({ db }, owner.id)).councils;
  expect(council?.status).toBe("done");
  expect(council?.members.map((m) => m.revision)).toEqual(["Changed", "Changed", null]);
  // A queued question must never go to another model after the person chose this one.
  const second = await startCouncil({ db }, owner.id, input);
  await db
    .update(schema.agents)
    .set({ brain: "codex", machineId, ownerUserId: owner.id })
    .where(eq(schema.agents.id, input.members[1].agentId));
  await runCouncil({ ...f, machines }, org.id, second.id);
  expect(asked).toHaveLength(1);
  expect(f.provider.calls).toHaveLength(6);
  expect((await getCouncilBoard({ db }, owner.id)).councils[0]?.status).toBe("failed");
});
