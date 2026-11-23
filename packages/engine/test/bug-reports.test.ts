import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { bugReportDesk, bugReportDeskView, getMembership, hidesBugDesk, listDms, openBugReport } from "../src";
import { addUser, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

describe("the bug reports' desk (docs/adr/doug-0064-report-a-bug.md)", () => {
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
