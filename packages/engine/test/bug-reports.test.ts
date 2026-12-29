import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { exhaust, product } from "@dougbot/ui/testing/property";
import {
  bugDeskNow,
  bugReportDesk,
  bugReportDeskView,
  bugReportPulls,
  claimBugInvite,
  clearReportPullCache,
  createBugInvites,
  drainOutbox,
  enterBugDesk,
  getMembership,
  hidesBugDesk,
  listBugInvites,
  listDeskPulls,
  listDms,
  openBugReport,
  postPersonMessage,
  reporterTopic,
  revokeBugInvite,
  revokeBugInvites,
  signupAdmission,
  startSession,
  touchBugReporter,
} from "../src";
import { personAgentDmKey } from "../src/dms";
import { addUser, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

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

  test("someone from outside comes in through an invitation and lands in their own DM with the agent, the same one each time", async () => {
    const f = await setup();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const zeca = await addUser(f.db, "zeca");
    expect(await bugReportDeskView(f.db, desk, zeca.id)).toEqual({
      agent: { id: f.agent.id, name: f.agent.name, handle: f.agent.handle },
      workspace: { id: f.org.id, name: f.org.name },
      member: false,
      channelId: null,
    });
    const [invite] = await createBugInvites(f.db, desk, ["Zeca"]);
    expect(await claimBugInvite(f.db, desk, zeca.id, invite?.token ?? "")).toBe("joined");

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
    const f = await setup();
    const zeca = await addUser(f.db, "zeca");
    const [invite] = await createBugInvites(f.db, { orgId: f.org.id, agentId: f.agent.id }, [null]);
    await claimBugInvite(f.db, { orgId: f.org.id, agentId: f.agent.id }, zeca.id, invite?.token ?? "");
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
    const f = await setup();
    await openBugReport({ db: f.db }, { orgId: f.org.id, agentId: f.agent.id }, f.owner.id);
    expect((await getMembership(f.db, f.owner.id, f.org.id))?.role).toBe("owner");
  });

  test("an archived agent closes the desk", async () => {
    const f = await setup();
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

describe('the reporter\'s pull requests, and which reached production (addendum "my pull requests")', () => {
  test("every one the agent linked, newest first, with GitHub's state and whether the running commit holds its merge", async () => {
    const f = await setup();
    clearReportPullCache();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const zeca = await addUser(f.db, "zeca");
    expect(
      await bugReportPulls(
        { db: f.db, fetch: (async () => new Response("{}")) as unknown as typeof fetch },
        desk,
        zeca.id,
        "run1",
      ),
    ).toEqual([]);
    const [invite] = await createBugInvites(f.db, desk, [null]);
    await claimBugInvite(f.db, desk, zeca.id, invite?.token ?? "");
    const { channelId } = await openBugReport({ db: f.db, pubsub: f.pubsub }, desk, zeca.id);
    const say = (body: string, at: string, authorType: "agent" | "person" = "agent") =>
      f.db.insert(schema.messages).values({
        orgId: f.org.id,
        channelId,
        authorType,
        authorAgentId: authorType === "agent" ? f.agent.id : null,
        authorUserId: authorType === "person" ? zeca.id : null,
        body,
        createdAt: new Date(at),
      });
    await say("Abri a PR #7: https://github.com/DougBotAPP/dougbot/pull/7", "2026-11-20T10:00:00Z");
    await say(
      "Atualizei a https://github.com/DougBotAPP/dougbot/pull/7 e abri https://github.com/DougBotAPP/dougbot/pull/9",
      "2026-11-21T10:00:00Z",
    );
    await say("E a https://github.com/DougBotAPP/dougbot/pull/12", "2026-11-22T10:00:00Z");
    await say("Outro repositório: https://github.com/someone/else/pull/3", "2026-11-22T11:00:00Z");
    // A link the person pasted is not the agent's work.
    await say("Vi a https://github.com/DougBotAPP/dougbot/pull/40", "2026-11-22T12:00:00Z", "person");

    const asked: string[] = [];
    const github = async (input: string | URL | Request) => {
      const path = String(input).replace("https://api.github.com/repos/DougBotAPP/dougbot", "");
      asked.push(path);
      const body: Record<string, unknown> = {
        "/pulls/7": {
          title: "Login no Safari",
          state: "closed",
          merged_at: "2026-11-20T12:00:00Z",
          merge_commit_sha: "m7",
        },
        "/pulls/9": {
          title: "Menu no celular",
          state: "closed",
          merged_at: "2026-11-21T12:00:00Z",
          merge_commit_sha: "m9",
        },
        "/pulls/12": { title: "Upload de vídeo", state: "open", merged_at: null, merge_commit_sha: null },
        "/compare/m7...run1": { status: "ahead" },
        "/compare/m9...run1": { status: "diverged" },
      };
      return path in body ? Response.json(body[path]) : new Response("not found", { status: 404 });
    };
    const pulls = await bugReportPulls({ db: f.db, fetch: github as typeof fetch }, desk, zeca.id, "run1");
    expect(pulls.map((p) => [p.number, p.state, p.deployed, p.title])).toEqual([
      [12, "open", null, "Upload de vídeo"],
      [9, "merged", false, "Menu no celular"],
      [7, "merged", true, "Login no Safari"],
    ]);
    expect(pulls[0]?.url).toBe("https://github.com/DougBotAPP/dougbot/pull/12");

    // Asked again within the cache's time: GitHub isn't.
    const before = asked.length;
    await bugReportPulls({ db: f.db, fetch: github as typeof fetch }, desk, zeca.id, "run1");
    expect(asked.length).toBe(before);

    // A server that doesn't know its commit can't say what is in production; GitHub down reads as unknown.
    clearReportPullCache();
    const unknown = await bugReportPulls({ db: f.db, fetch: github as typeof fetch }, desk, zeca.id, null);
    expect(unknown.find((p) => p.number === 7)?.deployed).toBeNull();
    clearReportPullCache();
    const down = await bugReportPulls(
      { db: f.db, fetch: (async () => new Response("", { status: 503 })) as unknown as typeof fetch },
      desk,
      zeca.id,
      "run1",
    );
    expect(down.map((p) => p.state)).toEqual(["unknown", "unknown", "unknown"]);

    // A private repository answers only with the desk's token, which goes on every call.
    clearReportPullCache();
    const sent: (string | null)[] = [];
    const privateRepo = async (input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      sent.push(auth);
      return auth === "Bearer ghs_read" ? github(input) : new Response("not found", { status: 404 });
    };
    const withToken = await bugReportPulls(
      { db: f.db, fetch: privateRepo as typeof fetch },
      { ...desk, githubToken: "ghs_read" },
      zeca.id,
      "run1",
    );
    expect(withToken.map((p) => [p.number, p.deployed])).toEqual([
      [12, null],
      [9, false],
      [7, true],
    ]);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((a) => a === "Bearer ghs_read")).toBe(true);
  });

  test("the desk carries the read token only when it is set", () => {
    const ids = { BUG_REPORTS_ORG_ID: "o", BUG_REPORTS_AGENT_ID: "a" };
    expect(bugReportDesk(ids)).toEqual({ orgId: "o", agentId: "a" });
    expect(bugReportDesk({ ...ids, BUG_REPORTS_GITHUB_TOKEN: "t" })).toEqual({
      orgId: "o",
      agentId: "a",
      githubToken: "t",
    });
  });
});

describe('partner developers by invitation (addendum "by invitation")', () => {
  test("a link works once, for one person; revoked, unknown or spent it lets nobody in", async () => {
    const f = await setup();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const [zeca, rita, ana] = [await addUser(f.db, "zeca"), await addUser(f.db, "rita"), await addUser(f.db, "ana")];
    const made = await createBugInvites(f.db, desk, ["Zeca", null]);
    expect(made.map((m) => m.label)).toEqual(["Zeca", null]);
    // Only the hash is kept: the token is nowhere in the table.
    const stored = await f.db.select().from(schema.bugReportInvites);
    expect(JSON.stringify(stored)).not.toContain(made[0]?.token ?? "x");

    expect(await claimBugInvite(f.db, desk, zeca.id, made[0]?.token ?? "")).toBe("joined");
    expect((await getMembership(f.db, zeca.id, f.org.id))?.role).toBe("member");
    // Opened again by the same person: they are in, nothing changes.
    expect(await claimBugInvite(f.db, desk, zeca.id, made[0]?.token ?? "")).toBe("member");
    await expect(claimBugInvite(f.db, desk, rita.id, made[0]?.token ?? "")).rejects.toMatchObject({
      code: "bug_report.invite_used",
    });
    await expect(claimBugInvite(f.db, desk, rita.id, "not-a-token")).rejects.toMatchObject({
      code: "bug_report.invite_invalid",
    });
    expect(await revokeBugInvites(f.db, desk)).toBe(1);
    await expect(claimBugInvite(f.db, desk, ana.id, made[1]?.token ?? "")).rejects.toMatchObject({
      code: "bug_report.invite_invalid",
    });
    expect(await getMembership(f.db, ana.id, f.org.id)).toBeNull();
  });

  test("the panel's list: states, the person, last seen, pull requests; revoking a used one takes the person out", async () => {
    const f = await setup();
    clearReportPullCache();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const zeca = await addUser(f.db, "zeca");
    const [used, waiting] = await createBugInvites(f.db, desk, ["Zeca", "Rita"]);
    await claimBugInvite(f.db, desk, zeca.id, used?.token ?? "");
    await touchBugReporter(f.db, desk, zeca.id, new Date("2026-11-23T12:00:00Z"));
    const noGitHub = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    let list = await listBugInvites({ db: f.db, fetch: noGitHub }, desk, null);
    const byLabel = (label: string) => list.find((i) => i.label === label);
    expect(byLabel("Zeca")).toMatchObject({
      state: "accepted",
      lastSeenAt: "2026-11-23T12:00:00.000Z",
      person: { id: zeca.id, name: "zeca", email: zeca.email },
      pulls: { opened: 0, merged: 0, deployed: 0 },
    });
    expect(byLabel("Rita")).toMatchObject({ state: "pending", person: null });

    // The agent linked a pull request in Zeca's conversation: Zeca is producing.
    const { channelId } = await openBugReport({ db: f.db, pubsub: f.pubsub }, desk, zeca.id);
    await f.db.insert(schema.messages).values({
      orgId: f.org.id,
      channelId,
      authorType: "agent",
      authorAgentId: f.agent.id,
      body: "Abri a PR #5: https://github.com/DougBotAPP/dougbot/pull/5",
    });
    list = await listBugInvites({ db: f.db, fetch: noGitHub }, desk, null);
    expect(byLabel("Zeca")).toMatchObject({ state: "producing", pulls: { opened: 1 } });
    // The owner's list of every pull request, with whom each was for (addendum "the owner's pull requests").
    expect(await listDeskPulls({ db: f.db, fetch: noGitHub }, desk, null)).toEqual([
      expect.objectContaining({
        number: 5,
        state: "unknown",
        person: { id: zeca.id, name: "zeca", email: zeca.email },
      }),
    ]);

    expect(await revokeBugInvite({ db: f.db }, desk, used?.id ?? "")).toEqual({ revoked: true, removed: true });
    expect(await getMembership(f.db, zeca.id, f.org.id)).toBeNull();
    expect(await revokeBugInvite({ db: f.db }, desk, waiting?.id ?? "")).toEqual({ revoked: true, removed: false });
    list = await listBugInvites({ db: f.db, fetch: noGitHub }, desk, null);
    expect(list.map((i) => i.state)).toEqual(["revoked", "revoked"]);
    expect(await revokeBugInvite({ db: f.db }, desk, "00000000-0000-7000-8000-000000000000")).toBeNull();
  });
});

describe('who else is on the page now (addendum "who else is on")', () => {
  test("the other partners seen in the last minutes, by first name, with what they work on and whether the agent is at it", async () => {
    const f = await setup();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const zeca = await addUser(f.db, "Zeca Souza");
    const rita = await addUser(f.db, "Rita");
    const ana = await addUser(f.db, "Ana");
    const made = await createBugInvites(f.db, desk, ["Zeca", "Rita", "Ana"]);
    for (const [i, who] of [zeca, rita, ana].entries()) await claimBugInvite(f.db, desk, who.id, made[i]?.token ?? "");
    const now = new Date();
    await touchBugReporter(f.db, desk, zeca.id, now);
    await touchBugReporter(f.db, desk, rita.id, new Date(now.getTime() - 60_000));
    // Ana left the page ten minutes ago: not on now.
    await touchBugReporter(f.db, desk, ana.id, new Date(now.getTime() - 10 * 60_000));

    // Zeca reported a bug, and a new session after it; the agent is at work on the new one.
    const { channelId } = await openBugReport({ db: f.db, pubsub: f.pubsub }, desk, zeca.id);
    const say = (body: string) =>
      f.db
        .insert(schema.messages)
        .values({ orgId: f.org.id, channelId, authorType: "person", authorUserId: zeca.id, body });
    await say("A prévia do PDF não abre");
    await startSession(f.db, zeca.id, f.org.id, channelId);
    const [asked] = await say("O botão de enviar não faz nada no Safari").returning({ id: schema.messages.id });
    if (!asked) throw new Error("the report is in");
    await f.db.insert(schema.agentRuns).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId,
      threadRootId: asked.id,
      triggerMessageId: asked.id,
      trigger: "dm",
      hop: 1,
      status: "running",
      startedAt: new Date(),
      heartbeatAt: new Date(),
    });

    const seenByRita = await bugDeskNow(f.db, desk, rita.id, now);
    expect(seenByRita).toEqual([
      {
        id: zeca.id,
        name: "Zeca",
        title: "O botão de enviar não faz nada no Safari",
        working: true,
        seenAt: now.toISOString(),
      },
    ]);
    // Zeca sees Rita, who hasn't written yet; nobody sees themselves.
    expect(await bugDeskNow(f.db, desk, zeca.id, now)).toMatchObject([
      { id: rita.id, name: "Rita", title: null, working: false },
    ]);
    // Revoked, Rita is gone from the list.
    await revokeBugInvite({ db: f.db }, desk, made[1]?.id ?? "");
    expect(await bugDeskNow(f.db, desk, zeca.id, now)).toEqual([]);
  });
});

describe('an invitation opens sign-up where it is closed (addendum "by invitation")', () => {
  test("an unspent link lets a new address make its account; spent or revoked, it doesn't", async () => {
    const f = await setup();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const closed = { allowSignup: false, ownerByLink: false };
    const [one, two] = await createBugInvites(f.db, desk, ["Zeca", "Rita"]);
    expect(await signupAdmission(f.db, "zeca@example.com", closed)).toBeNull();
    expect(await signupAdmission(f.db, "zeca@example.com", closed, { access: one?.token })).toBe("bug_invite");
    const zeca = await addUser(f.db, "zeca");
    await claimBugInvite(f.db, desk, zeca.id, one?.token ?? "");
    expect(await signupAdmission(f.db, "outro@example.com", closed, { access: one?.token })).toBeNull();
    await revokeBugInvites(f.db, desk);
    expect(await signupAdmission(f.db, "rita@example.com", closed, { access: two?.token })).toBeNull();
  });
});

describe('open to anyone (addendum "open to anyone")', () => {
  test("whoever signs in comes in, listed for the operator; revoked, they stay out; the desk's word opens sign-up", async () => {
    const f = await setup();
    const desk = { orgId: f.org.id, agentId: f.agent.id };
    const rita = await addUser(f.db, "rita");
    expect(await enterBugDesk(f.db, desk, rita.id)).toBe("joined");
    expect(await enterBugDesk(f.db, desk, rita.id)).toBe("member");
    const noGitHub = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const [row] = await listBugInvites({ db: f.db, fetch: noGitHub }, desk, null);
    expect(row).toMatchObject({ label: null, state: "accepted", person: { id: rita.id } });
    // A report opens straight away for someone new.
    const bia = await addUser(f.db, "bia");
    expect((await openBugReport({ db: f.db, pubsub: f.pubsub }, desk, bia.id)).orgId).toBe(f.org.id);

    await revokeBugInvite({ db: f.db }, desk, row?.id ?? "");
    await expect(enterBugDesk(f.db, desk, rita.id)).rejects.toMatchObject({ code: "bug_report.invite_only" });
    await expect(openBugReport({ db: f.db, pubsub: f.pubsub }, desk, rita.id)).rejects.toMatchObject({
      code: "bug_report.invite_only",
    });

    const closed = { allowSignup: false, ownerByLink: false };
    expect(await signupAdmission(f.db, "novo@example.com", closed, { access: "reportabug" })).toBeNull();
    expect(
      await signupAdmission(f.db, "novo@example.com", { ...closed, bugDesk: true }, { access: "reportabug" }),
    ).toBe("bug_desk");
  });
});

describe("report desk properties", () => {
  const now = new Date("2026-11-25T13:00:00Z");
  const at = (ms: number) => new Date(now.getTime() + ms);
  const link = (n: number) => `https://github.com/DougBotAPP/dougbot/pull/${n}`;

  async function reporters(count: number) {
    const { db, org, agent, owner } = await setup();
    const desk = { orgId: org.id, agentId: agent.id };
    const people = Array.from({ length: count }, (_, i) => ({
      i,
      id: `reporter-${i}`,
      name: `Person${i} Last`,
      email: `person${i}@example.test`,
      channelId: crypto.randomUUID(),
      session: crypto.randomUUID(),
    }));
    await db.insert(schema.users).values(people.map(({ id, name, email }) => ({ id, name, email })));
    await db
      .insert(schema.organizationMembers)
      .values(people.map((p) => ({ orgId: org.id, userId: p.id, role: "member" as const })));
    const invites = people.map((p) => ({
      orgId: org.id,
      id: crypto.randomUUID(),
      usedByUserId: p.id,
      usedAt: at(-300_000),
      lastSeenAt: at(-p.i),
      tokenHash: crypto.randomUUID(),
    }));
    await db.insert(schema.bugReportInvites).values(invites);
    await db.insert(schema.channels).values(
      people.map((p) => ({
        orgId: org.id,
        id: p.channelId,
        name: p.id,
        kind: "dm" as const,
        dmKey: personAgentDmKey(p.id, agent.id),
      })),
    );
    return { db, orgId: org.id, desk, people, invites, owner };
  }

  test("aad12027ed: arbitrary separators in a name cannot split the reporter's byline", () => {
    exhaust(
      product(["", "A", "Ana Maria", "Carla"], ["<", ">", "\r", "\n", "\r\n"], ["", "B", "<x>"]),
      ([a, sep, b]) => {
        const email = "person@example.test";
        const topic = reporterTopic({ name: a + sep + b, email });
        expect(topic).toMatch(/^Bug report by: [^<>\r\n]+ <person@example\.test>$/);
      },
    );
  });

  // 2b35b85578, 807b3707e9, 98c8c9524a: one association per person and PR, not per mention or per desk.
  test("the operator and personal lists preserve the first link per reporter and agree on every state", async () => {
    const { db, orgId, desk, people } = await reporters(40);
    await db.insert(schema.messages).values(
      people.flatMap(({ id, channelId, i }) => {
        const base = { orgId, channelId, authorType: "agent" as const, authorAgentId: desk.agentId };
        return [
          { ...base, body: link(1), createdAt: at(i) },
          { ...base, body: `${link(i + 2)} ${link(1)} ${link(i + 2)}`, createdAt: at(100 + i) },
          { orgId, channelId, authorType: "person" as const, authorUserId: id, body: link(99), createdAt: at(200 + i) },
        ];
      }),
    );
    const calls: string[] = [];
    const deps = {
      db,
      fetch: (async (input: string) => {
        calls.push(input);
        if (input.includes("/compare/")) return Response.json({ status: "identical" });
        const n = Number(input.split("/").at(-1));
        if (n % 4 === 0) return new Response(null, { status: 503 });
        return Response.json({
          title: "Private title",
          state: n % 4 === 2 ? "open" : "closed",
          merged_at: n % 4 === 1 ? now.toISOString() : null,
          merge_commit_sha: "shared",
        });
      }) as unknown as typeof fetch,
    };
    const {
      queries,
      result: [pulls, invites],
    } = await countQueries(() => Promise.all([listDeskPulls(deps, desk, "main"), listBugInvites(deps, desk, "main")]));
    expect(pulls).toHaveLength(80);
    expect(pulls.map((p) => p.linkedAt)).toEqual(
      pulls
        .map((p) => p.linkedAt)
        .sort()
        .reverse(),
    );
    exhaust(people, ({ i, id, name, email }) => {
      const n = i + 2,
        merged = n % 4 === 1;
      const pair = pulls.filter((p) => p.person.id === id);
      expect(pair.map((p) => [p.number, p.linkedAt, p.state, p.deployed])).toEqual([
        [
          n,
          at(100 + i).toISOString(),
          ["unknown", "merged", "open", "closed"][n % 4] ?? "invalid",
          merged ? true : null,
        ],
        [1, at(i).toISOString(), "merged", true],
      ]);
      expect(pair[0]?.person).toEqual({ id, name, email });
      expect(pair[0]).not.toHaveProperty("title");
      expect(invites.find((r) => r.person?.id === id)).toMatchObject({
        state: "producing",
        pulls: { opened: 2, merged: merged ? 2 : 1, deployed: merged ? 2 : 1, lastAt: at(100 + i).toISOString() },
      });
    });
    expect(queries).toBe(3);
    expect(calls.filter((s) => s.endsWith("/pulls/1"))).toHaveLength(1);
    expect(calls.filter((s) => s.includes("/compare/"))).toHaveLength(1);
    for (const { id, i } of people.slice(0, 5)) {
      const mine = await bugReportPulls(deps, desk, id, "main");
      expect(mine.map((p) => p.number)).toEqual([i + 2, 1]);
      expect(mine[1]?.title).toBe("Private title");
    }
  });

  test("383d338a6b: concurrent panels share in-progress reads, failures retry and independent readers keep their own results", async () => {
    const { db, orgId, desk, people } = await reporters(8);
    await db.insert(schema.messages).values(
      people.map((p) => ({
        orgId,
        channelId: p.channelId,
        authorType: "agent" as const,
        authorAgentId: desk.agentId,
        body: link(3),
      })),
    );
    let calls = 0;
    const deps = {
      db,
      fetch: (async () => {
        calls++;
        await Bun.sleep(15);
        return calls === 1 ? new Response(null, { status: 503 }) : Response.json({ title: "Recovered", state: "open" });
      }) as unknown as typeof fetch,
    };
    for (const state of ["unknown", "open", "open"] as const) {
      const all = await listDeskPulls(deps, desk, null);
      expect(all.map((p) => p.state)).toEqual(people.map(() => state));
    }
    expect(calls).toBe(2);
    for (const [i, githubToken] of ["sample-a", "sample-b", "sample-a", undefined].entries()) {
      await listDeskPulls(deps, { ...desk, githubToken }, null);
      expect(calls).toBe(i === 0 ? 3 : 4);
    }
    const other = {
      db,
      fetch: (async () => Response.json({ title: "Other", state: "closed" })) as unknown as typeof fetch,
    };
    expect((await listDeskPulls(other, desk, null)).map((p) => p.state)).toEqual(people.map(() => "closed"));
  });

  // f5ba0cca84: a person may have multiple invite rows, but they have only one presence.
  test("only the latest active visit for each other member inside the strict three-minute window counts", async () => {
    const { db, desk, people, invites } = await reporters(8);
    const offsets = [-180001, -180000, -179999, -1, 0];
    const rows = invites.flatMap(({ usedByUserId, orgId }, i) =>
      offsets.slice(0, (i % 5) + 1).map((offset) => ({
        orgId,
        usedByUserId,
        id: crypto.randomUUID(),
        tokenHash: crypto.randomUUID(),
        usedAt: at(-350000),
        lastSeenAt: at(offset),
        revokedAt: i === 4 ? now : null,
      })),
    );
    await db.delete(schema.bugReportInvites);
    await db.insert(schema.bugReportInvites).values(rows);
    for (const person of people) {
      const result = await bugDeskNow(db, desk, person.id, now);
      const expected = people.filter((p) => p.i % 5 >= 2 && p.i !== 4 && p !== person);
      expect(result.map((r) => r.id).sort()).toEqual(expected.map((p) => p.id).sort());
      exhaust(expected, (p) =>
        expect(result.find((r) => r.id === p.id)?.seenAt).toBe(at(p.i % 5 === 2 ? -179999 : -1).toISOString()),
      );
    }
  });

  test("titles for current, carried and named conversations stay in their own DM with bounded queries", async () => {
    const { db, desk, people, orgId, owner } = await reporters(40);
    await db.insert(schema.conversationSessions).values(
      people.map((p) => ({
        orgId,
        channelId: p.channelId,
        id: p.session,
        startedAt: now,
        spans: [{ from: at(-500).toISOString(), until: now.toISOString() }],
      })),
    );
    await db.insert(schema.conversationSessionNames).values(
      people
        .filter((p) => p.i % 4 === 0)
        .map((p) => ({
          orgId,
          channelId: p.channelId,
          tab: p.session,
          title: `Named ${p.i}`,
        })),
    );
    await db.insert(schema.messages).values(
      people.flatMap(({ i, id, channelId }) => {
        const base = { orgId, channelId, authorType: "person" as const, authorUserId: id };
        return [
          { ...base, body: "not carried", createdAt: at(-501) },
          { ...base, body: `Before ${i}`, createdAt: at(-500) },
          { ...base, body: "panel", meta: { panelSession: true }, createdAt: now },
          { ...base, body: "deleted", createdAt: at(1), deletedAt: at(3) },
          { ...base, body: `After ${i}`, createdAt: at(2), threadId: i % 4 === 1 ? crypto.randomUUID() : null },
        ];
      }),
    );
    const { queries, result } = await countQueries(() => bugDeskNow(db, desk, owner.id, now));
    expect(result).toHaveLength(people.length);
    exhaust(people, ({ i, id }) =>
      expect(result[i]).toEqual({
        id,
        name: `Person${i}`,
        title: `${["Named", "Before", "After", "After"][i % 4]} ${i}`,
        working: false,
        seenAt: at(-i).toISOString(),
      }),
    );
    expect(queries).toBeLessThanOrEqual(5);
  });
});

test("859bfaaed6, 4155ebf69c, 818f811290: every entry order reopens exactly the reporter's own conversation", async () => {
  const { db, org, agent, pubsub } = await setup();
  const desk = { orgId: org.id, agentId: agent.id };
  const conversations = new Set<string>();
  for (const [claimFirst, enterFirst, readFirst] of product([true, false], [true, false], [true, false])) {
    const who = await addUser(db, `tester${conversations.size}`);
    const view = () => bugReportDeskView(db, desk, who.id);
    if (readFirst) expect(await view()).toMatchObject({ member: false, channelId: null });
    if (claimFirst) {
      const [invite] = await createBugInvites(db, desk, [who.name]);
      expect(await claimBugInvite(db, desk, who.id, invite?.token ?? "")).toBe("joined");
    }
    if (enterFirst) expect(await enterBugDesk(db, desk, who.id)).toBe(claimFirst ? "member" : "joined");
    const open = () => openBugReport({ db, pubsub }, desk, who.id);
    const report = await open();
    expect(conversations.has(report.channelId)).toBe(false);
    conversations.add(report.channelId);
    expect(await enterBugDesk(db, desk, who.id)).toBe("member");
    expect(await open()).toEqual(report);
    expect(await view()).toMatchObject({ member: true, channelId: report.channelId });
  }
});
