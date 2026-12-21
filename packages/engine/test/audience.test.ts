import { afterEach, describe, expect, test } from "bun:test";
import { BRAIN_PROTOCOL, userTopic } from "@dougbot/adapters";
import { and, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  addChannelMember,
  agentRights,
  audienceSql,
  canTalkTo,
  createAgent,
  createAgentGroup,
  createRole,
  createRoutine,
  dispatchMentions,
  drainOutbox,
  editsAgentSql,
  executeRoutineRun,
  ForbiddenError,
  getAgentBrain,
  getMembership,
  getTeam,
  insertMessageWithRuns,
  keptFor,
  keysReachSql,
  listAgentGroups,
  listAgents,
  listRoutines,
  listsAgentSql,
  listsAgentTo,
  managesAgentSql,
  managesRoutinesSql,
  openDm,
  orgOverview,
  PLAN_OPENED_JOB,
  postPersonMessage,
  type RouterStrategy,
  routeMessage,
  seesAgentDetails,
  seesAgentDetailsSql,
  setAgentBrain,
  setAgentEditors,
  setMemberRoles,
  speakerFor,
  speakerOf,
  updateAgent,
  updateOrgSettings,
  workingsOpenSql,
  workingsOpenTo,
} from "../src";
import { keysReach } from "../src/audience";
import { addMember, addUser, everyoneWithout, type Fixture, makeAdmin, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { storeAudience } from "./store-audience";

/** Every agent answers the whole team (docs/adr/doug-0201-agents-answer-the-whole-team.md). */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** ana owns the workspace and @dev; bia is a member in #general. */
async function world() {
  f = await setup({ reply: () => ({ chunks: ["ok"] }) });
  await f.db.update(schema.agents).set({ ownerUserId: f.owner.id }).where(eq(schema.agents.id, f.agent.id));
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
  return { bia };
}

const deps = () => ({ db: f.db, pubsub: f.pubsub });
const runsOf = async (messageId: string) =>
  (await f.db.select().from(schema.agentRuns)).filter((r) => r.triggerMessageId === messageId);

describe("who can talk to the agent", () => {
  test("another owner, an administrator and a member all talk to an agent stored as its owner's only: mentions, its DM, the team screen", async () => {
    const { bia } = await world();
    const lia = await addMember(f.db, f.org.id, "owner", "lia");
    const caio = await addMember(f.db, f.org.id, "admin", "caio");
    for (const u of [lia, caio]) await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: u.id });
    for (const mode of ["owner", "people"] as const) {
      await storeAudience(f.db, f.agent.id, { mode });
      for (const who of [lia, caio, bia]) {
        const sent = await postPersonMessage(deps(), who.id, f.org.id, f.general.id, { body: "@dev faz a capa" });
        expect(sent.notices).toBeUndefined();
        expect(await runsOf(sent.id)).toHaveLength(1);
        await drainOutbox(f.db, f.handlers);
        expect((await openDm(f.db, who.id, f.org.id, { agentId: f.agent.id })).kind).toBe("dm");
        const card = (await getTeam(f.db, who.id, f.org.id)).agents.find((a) => a.id === f.agent.id);
        expect(card?.canTalk).toBe(true);
      }
    }
  });

  test("moving an agent onto a plan, whoever does it and whatever an older app sends, changes nobody's reach", async () => {
    const { bia } = await world();
    const { machineId } = await pairMachine(deps(), f.owner.id, f.org.id, {
      name: "mac",
      protocol: BRAIN_PROTOCOL,
      exec: true,
    });
    await f.db
      .update(schema.machines)
      .set({ executors: { claude: { version: "2.1.304", loggedIn: true }, detectedAt: new Date().toISOString() } })
      .where(eq(schema.machines.id, machineId));
    await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, f.agent.id));
    const stored = async () => (await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id)))[0];
    for (const input of [{ brain: "claude_code" }, { onlyOwner: true }, { brain: "model" }] as const) {
      const view = await setAgentBrain({ db: f.db }, f.owner.id, f.org.id, f.agent.id, input);
      expect(view.onlyOwner).toBe(false);
      expect(await stored()).toMatchObject({ audienceMode: "everyone" });
    }
    await setAgentBrain({ db: f.db }, f.owner.id, f.org.id, f.agent.id, { brain: "claude_code", onlyOwner: true });
    expect((await getAgentBrain({ db: f.db }, f.owner.id, f.org.id, f.agent.id)).onlyOwner).toBe(false);
    const sent = await postPersonMessage(deps(), bia.id, f.org.id, f.general.id, { body: "@dev oi" });
    expect(await runsOf(sent.id)).toHaveLength(1);
    // Nobody is asked or told: there is no change of who it answers.
    expect((await f.db.select().from(schema.outbox)).filter((j) => j.kind === PLAN_OPENED_JOB)).toEqual([]);
    expect((await f.db.select().from(schema.auditLog)).some((a) => a.action === "agent.audience_changed")).toBe(false);
  });

  test("only a role without talk_to_agents keeps someone from an agent, with a notice of their own; its owner still talks to it", async () => {
    const { bia } = await world();
    await everyoneWithout(f.db, f.org.id, "talk_to_agents");
    const heard: unknown[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, bia.id), (e) => heard.push(e));
    const sent = await postPersonMessage(deps(), bia.id, f.org.id, f.general.id, { body: "@dev faz o relatório" });
    expect(await runsOf(sent.id)).toEqual([]);
    expect(sent.notices).toEqual([
      {
        agentId: f.agent.id,
        text: "You don't call agents here.",
        code: "channel.agents_denied",
        params: { agentId: f.agent.id, agentName: "Dev" },
      },
    ]);
    await Bun.sleep(5);
    expect(heard).toContainEqual(expect.objectContaining({ type: "agent.unavailable", agentId: f.agent.id }));
    await expect(openDm(f.db, bia.id, f.org.id, { agentId: f.agent.id })).rejects.toMatchObject({
      code: "channel.agents_denied",
    });
    await f.db.update(schema.agents).set({ ownerUserId: bia.id }).where(eq(schema.agents.id, f.agent.id));
    const own = await postPersonMessage(deps(), bia.id, f.org.id, f.general.id, { body: "@dev faz o relatório" });
    expect(await runsOf(own.id)).toHaveLength(1);
  });

  test("the router offers every agent to anyone whose roles talk to agents", async () => {
    const { bia } = await world();
    await storeAudience(f.db, f.agent.id, { mode: "owner" });
    const strategy: RouterStrategy = {
      name: "fixed",
      decide: async (input) => ({
        agents: input.candidates.map((c) => ({ agentId: c.agentId, score: 1 })),
        reason: "test",
      }),
    };
    const policy = { minScore: 0.5, maxAgents: 2, maxHops: 3 };
    const route = async () => {
      const m = await postPersonMessage(deps(), bia.id, f.org.id, f.general.id, { body: "alguém revisa o deploy?" });
      return routeMessage({ db: f.db, strategy, policy }, { orgId: f.org.id, messageId: m.id });
    };
    expect((await route()).runs.map((r) => r.agentId)).toEqual([f.agent.id]);
    await everyoneWithout(f.db, f.org.id, "talk_to_agents");
    expect(await route()).toMatchObject({ runs: [], skipped: "no_candidates" });
  });

  test("an agent asked by a member reaches another one stored as its owner's only", async () => {
    const { bia } = await world();
    const ops = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops", ownerUserId: f.owner.id },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: ops.id });
    await storeAudience(f.db, ops.id, { mode: "owner" });
    const asked = await postPersonMessage(deps(), bia.id, f.org.id, f.general.id, { body: "@dev verifica" });
    const [run] = await runsOf(asked.id);
    const { message } = await insertMessageWithRuns(
      f.db,
      {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: null, // asked in the channel, dev answers there
        author: { type: "agent", agentId: f.agent.id, runId: run?.id ?? "", hop: 1 },
        body: "@ops pode olhar o deploy?",
      },
      { startRuns: false },
    );
    const out = await dispatchMentions(f.db, { orgId: f.org.id, messageId: message.id }, { maxHops: 3 });
    expect(out.runs.map((r) => r.agentId)).toEqual([ops.id]);
  });

  test("routines: whoever makes them keeps them whatever the agent's stored audience; one whose creator no longer calls agents pauses", async () => {
    const { bia } = await world();
    const routineDeps = { db: f.db, pubsub: f.pubsub, context: f.context };
    const input = {
      agentId: f.agent.id,
      prompt: "Resuma o dia.",
      target: { type: "channel" as const, channelId: f.general.id },
      trigger: { type: "schedule" as const, phrase: "todo dia às 9h" },
    };
    const maker = await createRole(f.db, f.owner.id, f.org.id, { name: "Rotinas", permissions: ["manage_routines"] });
    await setMemberRoles(f.db, f.owner.id, f.org.id, bia.id, [maker.id]);
    const routine = await createRoutine(routineDeps, bia.id, f.org.id, input);
    expect((await listRoutines(f.db, bia.id, f.org.id)).map((r) => r.id)).toEqual([routine.id]);
    const fire = async () => {
      const [run] = await f.db
        .insert(schema.routineRuns)
        .values({ orgId: f.org.id, routineId: routine.id, at: new Date(), trigger: "schedule", status: "queued" })
        .returning();
      await executeRoutineRun(routineDeps, run?.id ?? "");
      const [after] = await f.db.select().from(schema.routines).where(eq(schema.routines.id, routine.id));
      return after;
    };
    await storeAudience(f.db, f.agent.id, { mode: "owner" });
    expect(await fire()).toMatchObject({ active: true, pausedReason: null });
    await everyoneWithout(f.db, f.org.id, "talk_to_agents");
    expect(await fire()).toMatchObject({ active: false, pausedReason: "audience" });
  });

  test("what was private stays so: the workings of an agent stored as its owner's only, for anyone but who edits or manages it", async () => {
    const { bia } = await world();
    const caio = await addMember(f.db, f.org.id, "admin", "caio");
    await storeAudience(f.db, f.agent.id, { mode: "owner" });
    const card = async (userId: string) =>
      (await getTeam(f.db, userId, f.org.id)).agents.find((a) => a.id === f.agent.id);
    expect(await card(bia.id)).toMatchObject({ canTalk: true, seesDetails: false, canManage: false, capabilities: [] });
    expect(await card(caio.id)).toMatchObject({ canTalk: true, seesDetails: true, canManage: true });
    // "Editar qualquer agente" alone doesn't open someone's private agent (ADR 0085 addendum of 2026-11-17).
    const managers = await createRole(f.db, f.owner.id, f.org.id, { name: "Gestores", permissions: ["manage_agents"] });
    await setMemberRoles(f.db, f.owner.id, f.org.id, bia.id, [managers.id]);
    expect(await card(bia.id)).toMatchObject({ canTalk: true, seesDetails: false, canManage: false });
    await expect(updateAgent(f.db, bia.id, f.org.id, f.agent.id, { role: "Suporte" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    // Its "Quem pode editar" lets her in.
    await setAgentEditors(f.db, f.owner.id, f.org.id, f.agent.id, { userIds: [bia.id], roleIds: [] });
    expect(await card(bia.id)).toMatchObject({ canTalk: true, seesDetails: true, canManage: false });
  });

  test("a personal workspace's new agent answers the family and keeps its workings for its owner; a team's keeps nothing", async () => {
    const { bia } = await world();
    const model = { model: "claude-sonnet-5-5" };
    await updateOrgSettings(f.db, f.owner.id, f.org.id, { mode: "personal" });
    const mine = await createAgent(f.db, f.owner.id, f.org.id, { name: "Casa", handle: "casa" }, model);
    const person = await getMembership(f.db, bia.id, f.org.id);
    expect(canTalkTo(mine, bia.id, await speakerFor(f.db, f.org.id, bia.id))).toBe(true);
    expect(seesAgentDetails(mine, bia.id, person)).toBe(false);
    await updateOrgSettings(f.db, f.owner.id, f.org.id, { mode: "team" });
    const team = await createAgent(f.db, f.owner.id, f.org.id, { name: "Time", handle: "time" }, model);
    expect(seesAgentDetails(team, bia.id, person)).toBe(true);
  });

  test("a personal workspace's new agent starts with every connected app and the calendar; a team's does not", async () => {
    await world();
    const model = { model: "claude-sonnet-5-5" };
    const [app] = await f.db
      .insert(schema.connectorConnections)
      .values({
        orgId: f.org.id,
        connector: "linear",
        toolPrefix: "linear",
        label: "Linear",
        serverUrl: "https://linear.example.com/mcp",
        authType: "none",
      })
      .returning();
    const grantsOf = async (agentId: string) =>
      (await f.db.select().from(schema.agentScopes).where(eq(schema.agentScopes.agentId, agentId))).map(
        (g) => `${g.connectionId ?? "-"} ${g.scope}`,
      );
    await updateOrgSettings(f.db, f.owner.id, f.org.id, { mode: "personal" });
    const mine = await createAgent(f.db, f.owner.id, f.org.id, { name: "Casa", handle: "casa" }, model);
    // ADR 0159 §3a: broad by default; sensitive tools still ask on every call.
    expect(await grantsOf(mine.id)).toEqual(
      expect.arrayContaining([`${app?.id} connector:*`, "- calendar:read", "- calendar:write"]),
    );
    await updateOrgSettings(f.db, f.owner.id, f.org.id, { mode: "team" });
    const team = await createAgent(f.db, f.owner.id, f.org.id, { name: "Time", handle: "time" }, model);
    const teamGrants = await grantsOf(team.id);
    expect(teamGrants).not.toContain(`${app?.id} connector:*`);
    expect(teamGrants).not.toContain("- calendar:write");
  });

  test("the migration takes people no longer in the workspace off the agents' lists, keeping the order", async () => {
    const { bia } = await world();
    const cid = await addMember(f.db, f.org.id, "member", "cid");
    const gone = await addUser(f.db, "gone");
    const stale = [cid.id, gone.id, bia.id];
    await f.db.update(schema.agents).set({ audienceMode: "people", audienceUserIds: stale });
    const file = await Bun.file(new URL("../../db/migrations/0162_agent_audience_members.sql", import.meta.url)).text();
    await f.db.execute(sql.raw(file));
    await f.db.execute(sql.raw(file));
    const [row] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    expect(row?.audienceUserIds).toEqual([cid.id, bia.id]);
  });

  test("the rules in SQL and in code agree: every stored audience, an owner or none, roles that talk to agents and not", async () => {
    const { bia } = await world();
    const cara = await addMember(f.db, f.org.id, "member", "cara");
    const dora = await addMember(f.db, f.org.id, "member", "dora");
    const caio = await addMember(f.db, f.org.id, "member", "caio");
    await makeAdmin(f.db, f.org.id, caio.id);
    // Cara holds the stored role; Dora one that still talks to agents once the base role doesn't.
    const support = await createRole(f.db, f.owner.id, f.org.id, { name: "Suporte" });
    const tech = await createRole(f.db, f.owner.id, f.org.id, { name: "Tecnologia", permissions: ["talk_to_agents"] });
    await setMemberRoles(f.db, f.owner.id, f.org.id, cara.id, [support.id]);
    await setMemberRoles(f.db, f.owner.id, f.org.id, dora.id, [tech.id]);
    const people = [f.owner.id, bia.id, cara.id, dora.id, caio.id];
    // 45813dbadd, 01ff7afdbd. Compare the projected booleans themselves, including for an ownerless agent.
    await everyoneWithout(f.db, f.org.id, "view_all_agents");
    let checked = 0;
    for (const base of ["talks", "does not"]) {
      if (base === "does not") await everyoneWithout(f.db, f.org.id, "talk_to_agents");
      const viewers = await Promise.all(
        people.map(async (person) => ({
          person,
          membership: await getMembership(f.db, person, f.org.id),
        })),
      );
      for (const audienceMode of ["everyone", "people", "owner"] as const)
        for (const ownerUserId of [bia.id, null])
          for (const editors of [false, true]) {
            const set = {
              audienceMode,
              ownerUserId,
              audienceUserIds: [dora.id],
              audienceRoleIds: [support.id],
              editorUserIds: editors ? [bia.id] : [],
              editorRoleIds: editors ? [tech.id] : [],
            };
            const [row] = await f.db.update(schema.agents).set(set).where(eq(schema.agents.id, f.agent.id)).returning();
            if (!row) throw new Error("no agent");
            for (const { person, membership } of viewers) {
              const id = sql`${person}::text`;
              const [found] = rowsOf<Record<string, boolean>>(
                await f.db.execute(sql`select ${audienceSql("a", id)} as talks, ${keysReachSql("a", id)} as reach, ${editsAgentSql("a", id)} as edits,
                ${managesAgentSql("a", id)} as manages, ${managesRoutinesSql("a", id)} as routines,
                ${listsAgentSql("a", id, membership)} as listed, ${workingsOpenSql("a", id)} as workings,
                ${seesAgentDetailsSql("a", id)} as sees from agents a where a.id = ${f.agent.id}::uuid`),
              );
              const rights = agentRights(row, person, membership);
              expect({ base, ...set, person, ...found } as Record<string, unknown>).toEqual({
                base,
                ...set,
                person,
                talks: canTalkTo(row, person, speakerOf(membership)),
                reach: keysReach(row, person, membership),
                sees: seesAgentDetails(row, person, membership),
                edits: rights.canEdit,
                manages: rights.canManage,
                routines: rights.canManageRoutines,
                listed: listsAgentTo(row, person, membership),
                workings: await workingsOpenTo(f.db, f.org.id, row, person),
              });
              checked++;
            }
          }
    }
    expect(checked).toBe(120);
    const [none] = rowsOf<{ ok: boolean }>(
      await f.db.execute(sql`select ${audienceSql("a", sql`null::text`)} as ok from agents a limit 1`),
    );
    expect(none?.ok).toBe(true);
  });

  test("keptFor: the owner, the people and the roles stored, everyone when it was open", () => {
    const a = {
      ownerUserId: "ana",
      audienceMode: "people" as const,
      audienceUserIds: ["bia"],
      audienceRoleIds: ["r1"],
    };
    expect([keptFor(a, "ana", []), keptFor(a, "bia", []), keptFor(a, "caio", ["r1"])]).toEqual([true, true, true]);
    expect([keptFor(a, "caio", ["r2"]), keptFor({ ...a, audienceMode: "owner" }, "bia", ["r1"])]).toEqual([
      false,
      false,
    ]);
    expect(keptFor({ ...a, audienceMode: "everyone" }, "caio", [])).toBe(true);
  });
});

describe("who sees every agent in Equipe's lists", () => {
  const listing = async (userId: string) => ({
    team: (await getTeam(f.db, userId, f.org.id)).agents.map((a) => a.name).sort(),
    groups: (await listAgentGroups(f.db, userId, f.org.id)).map((g) => `${g.name}:${g.agentIds.length}`),
    count: (await orgOverview(f.db, userId, f.org.id)).agents,
  });

  test("everyone who talks to agents lists them all; without that nor view_all_agents, only the ones they own or edit", async () => {
    f = await setup();
    const bento = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Bento", handle: "bento", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await storeAudience(f.db, bento.id, { mode: "owner" });
    await createAgentGroup({ db: f.db }, f.owner.id, f.org.id, { name: "Privado", agentIds: [bento.id] });
    const walt = await addMember(f.db, f.org.id, "member", "walt");
    const all = await listing(f.owner.id);
    expect(all.team).toEqual(["Bento", "Dev"]);
    expect(await listing(walt.id)).toEqual(all);
    const lists = async () => {
      const membership = await getMembership(f.db, walt.id, f.org.id);
      const rows = await f.db
        .select({ id: schema.agents.id })
        .from(schema.agents)
        .where(and(eq(schema.agents.id, bento.id), listsAgentSql("agents", sql`${walt.id}::text`, membership)));
      const agent = (await listAgents(f.db, walt.id, f.org.id)).find((a) => a.id === bento.id);
      const said = !!agent && listsAgentTo(agent, walt.id, membership);
      expect(rows.length > 0).toBe(said);
      return said;
    };
    await everyoneWithout(f.db, f.org.id, "view_all_agents");
    expect(await lists()).toBe(true);
    await everyoneWithout(f.db, f.org.id, "talk_to_agents");
    expect(await lists()).toBe(false);
    expect((await listing(walt.id)).team).toEqual([]);
    await setAgentEditors(f.db, f.owner.id, f.org.id, bento.id, { userIds: [walt.id], roleIds: [] });
    expect(await lists()).toBe(true);
  });

  test("the migration gives the key back to every workspace's base role, once", async () => {
    f = await setup();
    await everyoneWithout(f.db, f.org.id, "view_all_agents");
    const migration = sql.raw(
      await Bun.file(new URL("../../db/migrations/0275_view_all_agents.sql", import.meta.url)).text(),
    );
    await f.db.execute(migration);
    await f.db.execute(migration);
    const [base] = await f.db
      .select({ permissions: schema.orgRoles.permissions })
      .from(schema.orgRoles)
      .where(and(eq(schema.orgRoles.orgId, f.org.id), eq(schema.orgRoles.kind, "everyone")));
    expect(base?.permissions.filter((k) => k === "view_all_agents")).toEqual(["view_all_agents"]);
  });
});
