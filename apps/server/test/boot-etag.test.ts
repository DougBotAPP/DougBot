import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { enableCaches } from "@dougbot/engine";
import { matchesIfNoneMatch } from "../src/http/read-cache";
import { LIST_INSTRUCTIONS_MAX, truncateListInstructions } from "../src/routes/app/agents";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

describe("pure helpers", () => {
  test("matchesIfNoneMatch handles weak tags, strong tags, multi-ETag lists, quoted commas, wildcard, and invalid tags", () => {
    const tag = 'W/"abc123"';
    expect(matchesIfNoneMatch(undefined, tag)).toBe(false);
    expect(matchesIfNoneMatch("", tag)).toBe(false);
    expect(matchesIfNoneMatch('W/"abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('"abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('W/"other", W/"abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('W/"other", "abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('"has,comma", W/"abc123"', tag)).toBe(true);
    expect(matchesIfNoneMatch('"has,comma"', 'W/"has,comma"')).toBe(true);
    expect(matchesIfNoneMatch('"has,comma"', 'W/"comma"')).toBe(false);
    expect(matchesIfNoneMatch("*", tag)).toBe(true);
    expect(matchesIfNoneMatch('W/"other", *', tag)).toBe(true);
    expect(matchesIfNoneMatch('W/"different"', tag)).toBe(false);
    // RFC 9110 §8.8.3.2: weak prefix `W/` is case-sensitive and entity-tags must be quoted.
    expect(matchesIfNoneMatch('w/"abc123"', tag)).toBe(false);
    expect(matchesIfNoneMatch("abc123", tag)).toBe(false);
    expect(matchesIfNoneMatch('W/"abc123"', "")).toBe(false);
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

  test("RFC 9110 multi-ETag, wildcard, Accept-Encoding changes, and non-member rejection", async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const bootPath = `/api/app/organizations/${orgId}/boot?summary=1`;

    const first = await owner(bootPath, { headers: { "accept-encoding": "identity" } });
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag") as string;
    expect(etag).toBeTruthy();

    // Multi-ETag list containing the current tag returns 304 regardless of Accept-Encoding changes.
    for (const encoding of ["identity", "gzip", "zstd"]) {
      const multi = await owner(bootPath, {
        headers: { "if-none-match": `W/"stale1", ${etag}, "stale2"`, "accept-encoding": encoding },
      });
      expect(multi.status).toBe(304);
      expect(multi.headers.get("etag")).toBe(etag);
      expect(multi.headers.get("vary")).toContain("Accept-Encoding");
    }

    // Non-matching multi-ETag list returns 200 with compressed representation.
    const miss = await owner(bootPath, {
      headers: { "if-none-match": 'W/"stale1", W/"stale2"', "accept-encoding": "gzip" },
    });
    expect(miss.status).toBe(200);
    expect(miss.headers.get("etag")).toBe(etag);

    // Wildcard If-None-Match returns 304 for an authorized member, never for strangers or anonymous callers.
    const wild = await owner(bootPath, { headers: { "if-none-match": "*" } });
    expect(wild.status).toBe(304);

    const stranger = browser(t);
    await signUp(stranger, "stranger@example.com");
    expect((await stranger(bootPath, { headers: { "if-none-match": "*" } })).status).toBe(404);
    expect((await t.app.request(bootPath, { headers: { "if-none-match": "*" } })).status).toBe(401);
  });

  test("mutations across org sub-routes invalidate 304 and return fresh 200 with updated ETag", async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const org = `/api/app/organizations/${orgId}`;
    const bootPath = `${org}/boot?summary=1`;

    const expectFreshAfter = async (label: string, mutate: () => Promise<Response>, path = bootPath) => {
      const before = await owner(path);
      expect(before.status).toBe(200);
      const oldTag = before.headers.get("etag") as string;
      expect((await owner(path, { headers: { "if-none-match": oldTag } })).status).toBe(304);

      const writeRes = await mutate();
      expect(writeRes.status, `${label} write status`).toBeLessThan(300);

      const after = await owner(path, { headers: { "if-none-match": oldTag } });
      expect(after.status, `${label} must not return stale 304`).toBe(200);
      expect(after.headers.get("x-cache")).toBe("MISS");
      expect(after.headers.get("etag")).not.toBe(oldTag);
    };

    const madeAgent = await owner(`${org}/agents`, {
      json: { name: "Nova", handle: "nova", role: "Ops", instructions: "Initial ops prompt." },
    });
    expect(madeAgent.status).toBe(201);
    const nova = (await madeAgent.json()) as { id: string };

    await expectFreshAfter("PATCH agent", () =>
      owner(`${org}/agents/${nova.id}`, { method: "PATCH", json: { role: "Platform Ops" } }),
    );
    await expectFreshAfter("POST role", () =>
      owner(`${org}/roles`, { json: { name: "Reviewers", permissions: ["read"] } }),
    );
    await expectFreshAfter("PUT sidebar view", async () => {
      const cur = (await (await owner(`${org}/me/sidebar/view`)).json()) as { view: { showAllAgents: boolean } };
      return owner(`${org}/me/sidebar/view`, {
        method: "PUT",
        json: { view: { ...cur.view, showAllAgents: !cur.view.showAllAgents } },
      });
    });
    const colleague = await joinByInvitation(t, owner, orgId, "colleague@example.com");
    await colleague(`${org}/channels/${channelId}/messages`, { json: { body: "unread check" } });
    // Marking a channel read uses the narrow CHANNEL_READ_WRITE invalidation path (userListEpochs) and must refresh /boot.
    await expectFreshAfter("POST channel read", () => owner(`${org}/channels/${channelId}/read`, { json: {} }));
  });

  test("switching accounts in the same browser cookie jar never returns 304 with the previous account's ETag", async () => {
    const web = browser(t);
    await signUp(web, "first@example.com");
    const { orgId } = await seedOrg(web);
    // Invite second account into the same workspace and sign in as second account on the same browser jar.
    const second = await joinByInvitation(t, web, orgId, "second@example.com", { role: "admin" });
    expect((await second("/api/app/me")).status).toBe(200);
    await signUp(web, "third@example.com");

    const listed = (await (await web("/api/app/device-accounts")).json()) as {
      accounts: { user: { id: string; email: string } }[];
    };
    const firstAcct = listed.accounts.find((a) => a.user.email === "first@example.com");
    const thirdAcct = listed.accounts.find((a) => a.user.email === "third@example.com");
    expect(firstAcct && thirdAcct).toBeTruthy();

    // Switch to first account and warm /me and /boot ETags.
    expect((await web("/api/app/device-accounts/switch", { json: { userId: firstAcct?.user.id } })).status).toBe(204);
    const meFirst = await web("/api/app/me");
    const meTagFirst = meFirst.headers.get("etag") as string;
    const bootFirst = await web(`/api/app/organizations/${orgId}/boot?summary=1`);
    const bootTagFirst = bootFirst.headers.get("etag") as string;
    expect((await web("/api/app/me", { headers: { "if-none-match": meTagFirst } })).status).toBe(304);

    // Switch to third account on the same browser: sending first account's ETag must never return 304.
    expect((await web("/api/app/device-accounts/switch", { json: { userId: thirdAcct?.user.id } })).status).toBe(204);
    const meThird = await web("/api/app/me", { headers: { "if-none-match": meTagFirst } });
    expect(meThird.status).toBe(200);
    expect(((await meThird.json()) as { user: { email: string } }).user.email).toBe("third@example.com");
    expect(meThird.headers.get("etag")).not.toBe(meTagFirst);

    // Third account is not in first account's org: must get 404, never 304.
    const bootThird = await web(`/api/app/organizations/${orgId}/boot?summary=1`, {
      headers: { "if-none-match": bootTagFirst },
    });
    expect(bootThird.status).toBe(404);
  });
});
