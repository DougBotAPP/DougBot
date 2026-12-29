import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { filePath } from "@dougbot/tokens/message-links";
import {
  addChannelMember,
  checkLinksAsRecipient,
  checkPromise,
  classifyLinkAnswer,
  createArtifact,
  createChannel,
  driveFileOf,
  isSignInAddress,
  linksToCheck,
  openAsStranger,
  openDm,
  PROMISE_CHECK,
  promiseVerdict,
} from "../src";
import { addMember, setupEach } from "./fixtures";

/**
 * Two checks before a message leaves: its links opened as whoever reads it would ("Na pele do cliente"), and a deadline
 * being typed against the person's own commitments ("Antes de você prometer"). Neither sends nor stores anything.
 */

const setup = setupEach(afterEach);

const PUBLIC = "https://app.example.test";

/** A fake web: each address answers what the map says; the test never reaches the network. */
function fakeWeb(pages: Record<string, { status: number; location?: string; html?: string }>) {
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const open = (async (url: string, init?: RequestInit) => {
    asked.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const page = pages[url];
    if (!page) throw new Error("unreachable");
    return new Response(page.html ?? "", {
      status: page.status,
      headers: {
        ...(page.location ? { location: page.location } : {}),
        ...(page.html !== undefined ? { "content-type": "text/html" } : {}),
      },
    });
  }) as typeof fetch;
  return { open, asked };
}

describe("na pele do cliente: links as the recipient opens them", () => {
  test("reading an answer: status, sign-in redirects and pages that ask for access", () => {
    expect(classifyLinkAnswer({ status: 200, body: "<h1>Proposta</h1>" })).toBe("open");
    expect(classifyLinkAnswer({ status: 403 })).toBe("asks_access");
    expect(classifyLinkAnswer({ status: 404 })).toBe("broken");
    expect(classifyLinkAnswer({ status: 200, body: "<p>Você precisa de permissão</p>" })).toBe("asks_access");
    expect(classifyLinkAnswer({ status: 200, body: '<input type="password" name="p">' })).toBe("asks_access");
    expect(classifyLinkAnswer({ status: 302, location: "https://accounts.google.com/ServiceLogin?x=1" })).toBe(
      "asks_access",
    );
    expect(classifyLinkAnswer({ status: 302, location: "/next" })).toBe("redirect");
    expect(classifyLinkAnswer({ status: 500 })).toBe("unchecked");
    expect(isSignInAddress("https://example.com/users/sign_in")).toBe(true);
    expect(isSignInAddress("https://example.com/blog/signing-tips")).toBe(false);
  });

  test("the links of a text, once each, trailing punctuation off, capped", () => {
    const text = "Segue (https://a.test/x). E https://a.test/x, mais https://b.test/y?z=1!";
    expect(linksToCheck(text)).toEqual(["https://a.test/x", "https://b.test/y?z=1"]);
    const many = Array.from({ length: 9 }, (_, i) => `https://s${i}.test`).join(" ");
    expect(linksToCheck(many)).toHaveLength(5);
  });

  test("a stranger's visit: no cookie, redirects followed and checked, plain http never asked", async () => {
    const web = fakeWeb({
      "https://docs.test/d/1": { status: 302, location: "https://docs.test/d/1/view" },
      "https://docs.test/d/1/view": { status: 302, location: "https://accounts.google.com/signin" },
      "https://ok.test/": { status: 200, html: "<h1>Cardápio</h1>" },
    });
    expect(await openAsStranger("https://docs.test/d/1", web.open)).toBe("asks_access");
    expect(await openAsStranger("https://ok.test/", web.open)).toBe("open");
    expect(await openAsStranger("http://plain.test/", web.open)).toBe("unchecked");
    // A network failure (or the guard refusing a private address) says nothing about access.
    expect(await openAsStranger("https://10.0.0.1/admin", web.open)).toBe("unchecked");
    for (const a of web.asked) {
      expect(Object.keys(a.headers).map((k) => k.toLowerCase())).not.toContain("cookie");
      expect(Object.keys(a.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    }
    expect(web.asked.map((a) => a.url)).not.toContain("http://plain.test/");
  });

  test("a file of this Drive: checked by the app's rules for the others here, never fetched", async () => {
    const f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const client = await createChannel(f.db, f.owner.id, f.org.id, { name: "cliente", visibility: "private" });
    await addChannelMember(f.db, f.owner.id, f.org.id, client.id, { userId: bia.id });
    const mine = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const person = { type: "person" as const, userId: f.owner.id };
    const content = { kind: "document" as const, markdown: "# Proposta" };
    const hidden = await createArtifact(f.artifactDeps, person, f.org.id, {
      title: "Rascunho",
      channelId: mine.id,
      content,
    });
    const shared = await createArtifact(f.artifactDeps, person, f.org.id, {
      title: "Final",
      channelId: client.id,
      content,
    });
    const link = (id: string) => `${PUBLIC}/org/${f.org.id}/drive/${id}`;
    expect(driveFileOf(link(hidden.id), PUBLIC)).toEqual({ orgId: f.org.id, artifactId: hidden.id });
    expect(driveFileOf(`https://other.test/org/${f.org.id}/drive/${hidden.id}`, PUBLIC)).toBeNull();

    const web = fakeWeb({});
    for (const address of [
      link,
      (id: string) => PUBLIC + filePath(f.org.id, id),
      (id: string) => filePath(f.org.id, id, 1),
      (id: string) => `/api/app/organizations/${f.org.id}/artifacts/${id}/download`,
    ]) {
      const checks = await checkLinksAsRecipient(
        { db: f.db, publicUrl: PUBLIC, fetch: web.open },
        { orgId: f.org.id, userId: f.owner.id, channelId: client.id, urls: [address(hidden.id), address(shared.id)] },
      );
      expect(checks).toEqual([
        { url: address(hidden.id), verdict: "asks_access", blocked: 1 },
        { url: address(shared.id), verdict: "open" },
      ]);
    }
    expect(web.asked).toEqual([]);

    // Bia can't learn about a file she can't open by asking in her place: it comes back unchecked.
    const asBia = await checkLinksAsRecipient(
      { db: f.db, publicUrl: PUBLIC, fetch: web.open },
      { orgId: f.org.id, userId: bia.id, channelId: client.id, urls: [link(hidden.id)] },
    );
    expect(asBia).toEqual([{ url: link(hidden.id), verdict: "unchecked" }]);
  });

  test("only someone who reads the conversation may ask", async () => {
    const f = await setup();
    const caio = await addMember(f.db, f.org.id, "member", "caio");
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "secreto", visibility: "private" });
    await expect(
      checkLinksAsRecipient(
        { db: f.db, publicUrl: PUBLIC, fetch: fakeWeb({}).open },
        { orgId: f.org.id, userId: caio.id, channelId: secret.id, urls: ["https://a.test/"] },
      ),
    ).rejects.toThrow();
  });
});

describe("antes de você prometer", () => {
  // 2026-12-18 is a Friday.
  const friday = "2026-12-18";

  test("a full day offers the next weekday that isn't", () => {
    const v = promiseVerdict({
      day: friday,
      days: [
        { day: friday, tasks: 2, cards: 0, meetings: [{ title: "Cliente", start: "14:00", end: "15:00" }] },
        { day: "2026-12-21", tasks: 3, cards: 0, meetings: [] },
      ],
    });
    expect(v.conflict).toEqual({ kind: "busy_day", day: friday, tasks: 2, cards: 0, meetings: 1 });
    // Saturday and Sunday are skipped, Monday is full: Tuesday.
    expect(v.alternative).toEqual({ day: "2026-12-22" });
  });

  test("a light day is no conflict", () => {
    expect(promiseVerdict({ day: friday, days: [{ day: friday, tasks: 1, cards: 1, meetings: [] }] })).toEqual({
      conflict: null,
      alternative: null,
    });
    expect(PROMISE_CHECK.busyAt).toBeGreaterThan(2);
  });

  test("a meeting right before the promised hour: later that day", () => {
    const v = promiseVerdict({
      day: friday,
      time: "15:00",
      days: [
        { day: friday, tasks: 0, cards: 0, meetings: [{ title: "Reunião de pauta", start: "13:30", end: "14:45" }] },
      ],
    });
    expect(v.conflict).toEqual({ kind: "meeting", day: friday, title: "Reunião de pauta", until: "14:45" });
    expect(v.alternative).toEqual({ day: friday, time: "16:00" });
  });

  test("a meeting till the evening: the same hour on the next free weekday", () => {
    const v = promiseVerdict({
      day: friday,
      time: "18:00",
      days: [{ day: friday, tasks: 0, cards: 0, meetings: [{ title: "Evento", start: "16:00", end: "19:30" }] }],
    });
    expect(v.alternative).toEqual({ day: "2026-12-21", time: "18:00" });
  });

  test("the person's own tasks, cards and meetings, in their zone; nobody else's", async () => {
    const f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const [issue] = await f.db
      .insert(schema.issues)
      .values({
        orgId: f.org.id,
        number: 1,
        title: "Arte",
        dueDate: friday,
        createdByType: "person",
        createdById: f.owner.id,
      } as never)
      .returning();
    if (!issue) throw new Error("no issue");
    await f.db.insert(schema.issueAssignees).values({
      orgId: f.org.id,
      issueId: issue.id,
      assigneeType: "person",
      assigneeId: f.owner.id,
    });
    const event = (owner: string, startAt: string, endAt: string, title: string) => ({
      id: crypto.randomUUID(),
      orgId: f.org.id,
      ownerUserId: owner,
      provider: "internal",
      externalEventId: crypto.randomUUID(),
      title,
      startAt: new Date(startAt),
      endAt: new Date(endAt),
    });
    await f.db.insert(schema.meetingScheduledEvents).values([
      // 17:00–19:00 UTC is 14:00–16:00 in São Paulo.
      event(f.owner.id, "2026-12-18T17:00:00Z", "2026-12-18T19:00:00Z", "Cliente"),
      event(bia.id, "2026-12-18T12:00:00Z", "2026-12-18T20:00:00Z", "Dela"),
    ]);
    const v = await checkPromise(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      day: friday,
      timezone: "America/Sao_Paulo",
    });
    expect(v.conflict).toEqual({ kind: "busy_day", day: friday, tasks: 1, cards: 0, meetings: 1 });
    const atThree = await checkPromise(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      day: friday,
      time: "16:30",
      timezone: "America/Sao_Paulo",
    });
    expect(atThree.conflict).toEqual({ kind: "meeting", day: friday, title: "Cliente", until: "16:00" });
    expect(atThree.alternative).toEqual({ day: friday, time: "17:00" });
    const asBia = await checkPromise(f.db, {
      orgId: f.org.id,
      userId: bia.id,
      day: friday,
      timezone: "America/Sao_Paulo",
    });
    expect(asBia.conflict?.kind).toBe("busy_day");
    await expect(
      checkPromise(f.db, { orgId: f.org.id, userId: f.owner.id, day: "sexta", timezone: "America/Sao_Paulo" }),
    ).rejects.toThrow();
  });
});
