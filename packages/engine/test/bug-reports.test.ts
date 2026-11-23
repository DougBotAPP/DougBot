import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  bugReportDesk,
  bugReportDeskView,
  drainOutbox,
  getMembership,
  hidesBugDesk,
  listDms,
  openBugReport,
  postPersonMessage,
  reporterTopic,
} from "../src";
import { addUser, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

describe("the bug reports' desk (docs/adr/doug-0064-report-a-bug.md)", () => {
  test("the reporter in git's own form, nothing in the name that would break it", () => {
    expect(reporterTopic({ name: "Luiz Moreira", email: "luiz@example.com" })).toBe(
      "Bug report by: Luiz Moreira <luiz@example.com>",
    );
    expect(reporterTopic({ name: "<x>", email: "x@example.com" })).toBe("Bug report by: x <x@example.com>");
    expect(reporterTopic({ name: "  ", email: "y@example.com" })).toBe("Bug report by: y@example.com <y@example.com>");
  });

  test("exists only with both the workspace and the agent", () => {
    expect(bugReportDesk({})).toBeNull();
    expect(bugReportDesk({ BUG_REPORTS_ORG_ID: "o" })).toBeNull();
    expect(bugReportDesk({ BUG_REPORTS_AGENT_ID: "a" })).toBeNull();
    expect(bugReportDesk({ BUG_REPORTS_ORG_ID: "o", BUG_REPORTS_AGENT_ID: "a" })).toEqual({
      orgId: "o",
      agentId: "a",
    });
  });

  test("someone from outside joins as a member and lands in their own DM with the agent, the same one each time", async () => {
    f = await setup();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const zeca = await addUser(f.db, "zeca");
    expect(await bugReportDeskView(f.db, desk, zeca.id)).toEqual({
      agent: { id: f.agent.id, name: f.agent.name, handle: f.agent.handle },
      workspace: { id: f.org.id, name: f.org.name },
      member: false,
      channelId: null,
    });

    const opened = await openBugReport({ db: f.db, pubsub: f.pubsub }, desk, zeca.id);
    expect(opened).toMatchObject({ orgId: f.org.id, agentId: f.agent.id });
    expect((await getMembership(f.db, zeca.id, f.org.id))?.role).toBe("member");
    const dms = await listDms(f.db, zeca.id, f.org.id);
    expect(dms.map((d) => [d.channelId, d.with.type, d.with.id])).toEqual([[opened.channelId, "agent", f.agent.id]]);
    expect(await bugReportDeskView(f.db, desk, zeca.id)).toMatchObject({ member: true, channelId: opened.channelId });

    const again = await openBugReport({ db: f.db, pubsub: f.pubsub }, desk, zeca.id);
    expect(again.channelId).toBe(opened.channelId);

    // The DM says who reported, in git's own form, for the agent to sign its commits with (addendum "the reporter
    // signs"); a name changed since keeps it in step.
    const topicOf = async () =>
      (await f.db.select().from(schema.channels).where(eq(schema.channels.id, opened.channelId)))[0]?.topic;
    expect(await topicOf()).toBe(reporterTopic(zeca));
    await f.db.update(schema.users).set({ name: "Zeca Nunes" }).where(eq(schema.users.id, zeca.id));
    await openBugReport({ db: f.db, pubsub: f.pubsub }, desk, zeca.id);
    expect(await topicOf()).toBe(`Bug report by: Zeca Nunes <${zeca.email}>`);
  });

  test("the agent reads who reported with the conversation", async () => {
    f = await setup();
    const zeca = await addUser(f.db, "zeca");
    const opened = await openBugReport(
      { db: f.db, pubsub: f.pubsub },
      { orgId: f.org.id, agentId: f.agent.id },
      zeca.id,
    );
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, zeca.id, f.org.id, opened.channelId, {
      body: "o botão de enviar não faz nada",
    });
    await drainOutbox(f.db, f.handlers);
    expect(JSON.stringify(f.provider.calls[0]?.request.system)).toContain(
      `A direct conversation (topic: Bug report by: zeca <${zeca.email}>)`,
    );
  });

  test("an owner already in stays the owner", async () => {
    f = await setup();
    await openBugReport({ db: f.db }, { orgId: f.org.id, agentId: f.agent.id }, f.owner.id);
    expect((await getMembership(f.db, f.owner.id, f.org.id))?.role).toBe("owner");
  });

  test("an archived agent closes the desk", async () => {
    f = await setup();
    await f.db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, f.agent.id));
    const zeca = await addUser(f.db, "zeca");
    expect(await bugReportDeskView(f.db, { orgId: f.org.id, agentId: f.agent.id }, zeca.id)).toBeNull();
  });

  test("only who just reports there doesn't see the workspace among theirs", () => {
    const desk = { orgId: "o", agentId: "a" };
    const member = { orgId: "o", role: "member" as const, permissions: new Set<never>() };
    expect(hidesBugDesk(desk, member)).toBe(true);
    expect(hidesBugDesk(desk, { ...member, role: "owner" })).toBe(false);
    expect(hidesBugDesk(desk, { ...member, orgId: "other" })).toBe(false);
    expect(hidesBugDesk(null, member)).toBe(false);
  });
});
