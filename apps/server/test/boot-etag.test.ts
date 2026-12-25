import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { enableCaches } from "@dougbot/engine";
import { matchesIfNoneMatch } from "../src/http/read-cache";
import { LIST_INSTRUCTIONS_MAX, truncateListInstructions } from "../src/routes/app/agents";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

describe("pure helpers", () => {
  test("matchesIfNoneMatch handles weak tags, strong tags, lists, and wildcard", () => {
    const tag = 'W/"abc123"';
    expect(matchesIfNoneMatch(undefined, tag)).toBe(false);
    expect(matchesIfNoneMatch("", tag)).toBe(false);
    expect(matchesIfNoneMatch('W/"abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('"abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('W/"other", W/"abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('W/"other", "abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch("*", tag)).toBe(true);
    expect(matchesIfNoneMatch('W/"different"', tag)).toBe(false);
  });

  test("truncateListInstructions never splits UTF-16 surrogate pairs and keeps single-line cuts above 200 chars", () => {
    const short = "Answer customer questions politely.";
    expect(truncateListInstructions(short)).toBe(short);

    const singleLine = "word ".repeat(60).trim();
    const cutSingle = truncateListInstructions(singleLine);
    expect(cutSingle.length).toBeGreaterThan(200);
    expect(cutSingle.length).toBeLessThanOrEqual(LIST_INSTRUCTIONS_MAX);

    // Place a 2-code-unit emoji right straddling index LIST_INSTRUCTIONS_MAX - 1 / LIST_INSTRUCTIONS_MAX.
    const withEmoji = `${"a".repeat(LIST_INSTRUCTIONS_MAX - 1)}🚀trailing text`;
    const cutEmoji = truncateListInstructions(withEmoji);
    expect(cutEmoji.length).toBe(LIST_INSTRUCTIONS_MAX - 1);
    const lastCode = cutEmoji.charCodeAt(cutEmoji.length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
  });
});

describe("ETag and 304 Not Modified on read-cache", () => {
  let t: TestServer;
  beforeEach(async () => {
    enableCaches(true);
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  });
  afterEach(async () => {
    enableCaches(false);
    await t.close();
  });

  test("GET /boot returns weak ETag with no-store, answers 304 on If-None-Match, and refreshes with a new ETag after mutations", async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const bootPath = `/api/app/organizations/${orgId}/boot?summary=1`;

    const first = await owner(bootPath);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("vary")).toContain("Accept-Encoding");
    const etag1 = first.headers.get("etag");
    expect(etag1).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    const body1 = await first.json();
    expect(body1).toBeTruthy();

    // Unchanged warm read returns 304 with empty body and preserves security/cache headers.
    const second = await owner(bootPath, { headers: { "if-none-match": etag1 as string } });
    expect(second.status).toBe(304);
    expect(await second.text()).toBe("");
    expect(second.headers.get("etag")).toBe(etag1);
    expect(second.headers.get("cache-control")).toBe("no-store");
    expect(second.headers.get("x-cache")).toBe("HIT");
    expect(second.headers.get("vary")).toContain("Accept-Encoding");

    // Mutating a channel invalidates the epoch and returns 200 with a fresh ETag and updated payload.
    const created = await owner(`/api/app/organizations/${orgId}/channels`, { json: { name: "releases" } });
    expect(created.status).toBeLessThan(300);

    const third = await owner(bootPath, { headers: { "if-none-match": etag1 as string } });
    expect(third.status).toBe(200);
    expect(third.headers.get("x-cache")).toBe("MISS");
    const etag2 = third.headers.get("etag");
    expect(etag2).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(etag2).not.toBe(etag1);
    const body3 = await third.text();
    expect(body3).toContain("releases");

    // Revalidating with the new ETag returns 304 again.
    const fourth = await owner(bootPath, { headers: { "if-none-match": etag2 as string } });
    expect(fourth.status).toBe(304);
    expect(await fourth.text()).toBe("");

    // Posting a message also changes /boot (lastMessage / unread) and returns 200 with a newer ETag.
    await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, { json: { body: "hello boot" } });
    const fifth = await owner(bootPath, { headers: { "if-none-match": etag2 as string } });
    expect(fifth.status).toBe(200);
    expect(fifth.headers.get("etag")).not.toBe(etag2);
  });

  test("multi-user isolation: user A's ETag never returns 304 or leaks data to user B", async () => {
    const a = browser(t);
    await signUp(a, "a@example.com");
    const { orgId } = await seedOrg(a);
    const b = await joinByInvitation(t, a, orgId, "b@example.com", { role: "admin" });

    // Even on routes where two admins see identical JSON bytes (e.g. /roles or /agents), ETags are bound per user.
    for (const path of [
      `/api/app/organizations/${orgId}/roles`,
      `/api/app/organizations/${orgId}/agents?summary=1`,
      `/api/app/organizations/${orgId}/boot?summary=1`,
    ]) {
      const resA = await a(path);
      expect(resA.status).toBe(200);
      const etagA = resA.headers.get("etag");
      expect(etagA).toBeTruthy();

      const resB = await b(path, { headers: { "if-none-match": etagA as string } });
      expect(resB.status).toBe(200);
      const etagB = resB.headers.get("etag");
      expect(etagB).toBeTruthy();
      expect(etagB).not.toBe(etagA);
    }

    // Non-members are always refused (404), never 304.
    const stranger = browser(t);
    await signUp(stranger, "stranger@example.com");
    const bootA = await a(`/api/app/organizations/${orgId}/boot?summary=1`);
    const refused = await stranger(`/api/app/organizations/${orgId}/boot?summary=1`, {
      headers: { "if-none-match": bootA.headers.get("etag") as string },
    });
    expect(refused.status).toBe(404);
  });

  test("CORS public routes expose ETag in Access-Control-Expose-Headers on 200 and 304", async () => {
    const first = await t.app.request("/api/instance");
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(first.headers.get("access-control-allow-origin")).toBe("*");
    expect(first.headers.get("access-control-expose-headers")).toContain("ETag");

    const second = await t.app.request("/api/instance", { headers: { "if-none-match": etag as string } });
    expect(second.status).toBe(304);
    expect(second.headers.get("etag")).toBe(etag);
    expect(second.headers.get("access-control-expose-headers")).toContain("ETag");
  });
  test("summary=1 trims 15 KB instructions on /agents and /boot while preserving short text and full /agents/:id", async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const org = `/api/app/organizations/${orgId}`;

    const longText = `# Engineering Playbook\n\nReviews pull requests carefully and checks every migration.\n\n${"Detailed operational checklist line for backend services.\n".repeat(300)}`;
    const shortText = "Answers billing questions quickly.";
    expect(longText.length).toBeGreaterThan(15_000);

    const madeLong = await owner(`${org}/agents`, {
      json: { name: "Atlas", handle: "atlas", role: "Engineer", instructions: longText },
    });
    expect(madeLong.status).toBe(201);
    const atlas = (await madeLong.json()) as { id: string };

    const madeShort = await owner(`${org}/agents`, {
      json: { name: "Bia", handle: "bia", role: "Support", instructions: shortText },
    });
    expect(madeShort.status).toBe(201);
    const bia = (await madeShort.json()) as { id: string };

    // Summary list read omits the 15 KB tail and sets instructionsTruncated: true.
    type AgentItem = { id: string; instructions: string; instructionsTruncated?: boolean };
    const summaryRes = await owner(`${org}/agents?summary=1`);
    expect(summaryRes.status).toBe(200);
    const summaryAgents = ((await summaryRes.json()) as { agents: AgentItem[] }).agents;
    const atlasSummary = summaryAgents.find((a) => a.id === atlas.id);
    const biaSummary = summaryAgents.find((a) => a.id === bia.id);

    expect(atlasSummary?.instructionsTruncated).toBe(true);
    expect(atlasSummary?.instructions.length).toBeLessThanOrEqual(LIST_INSTRUCTIONS_MAX);
    expect(atlasSummary?.instructions).toContain("Reviews pull requests carefully");

    expect(biaSummary?.instructions).toBe(shortText);
    expect(biaSummary?.instructionsTruncated).toBeUndefined();

    // Boot with summary=1 returns the exact same slimmed agents list.
    const bootRes = await owner(`${org}/boot?summary=1&parts=agents`);
    expect(bootRes.status).toBe(200);
    const bootBody = (await bootRes.json()) as { parts: { agents: { status: number; body: { agents: AgentItem[] } } } };
    expect(bootBody.parts.agents.status).toBe(200);
    expect(bootBody.parts.agents.body.agents).toEqual(summaryAgents);

    // Unparameterized GET /agents stays backward-compatible for older clients.
    const fullListRes = await owner(`${org}/agents`);
    const fullListAgents = ((await fullListRes.json()) as { agents: AgentItem[] }).agents;
    expect(fullListAgents.find((a) => a.id === atlas.id)?.instructions).toBe(longText);
    expect(fullListAgents.find((a) => a.id === atlas.id)?.instructionsTruncated).toBeUndefined();

    // Detail endpoint always returns full instructions intact.
    const detailRes = await owner(`${org}/agents/${atlas.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { instructions: string };
    expect(detail.instructions).toBe(longText);
  });
});
