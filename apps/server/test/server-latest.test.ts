import { afterEach, beforeEach, expect, test } from "bun:test";
import { resetServerUpdateCache } from "@dougbot/engine";
import { startServerUpdateCheck } from "../src/server-update-check";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

/** docs/adr/doug-0071-outdated-server-notice.md: the official answer, the daily check, and who hears of it. */

const OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const quiet = { debug() {}, info() {}, warn() {}, error() {} } as never;

/** GitHub's compare between OLD and NEW: one plain commit and a merge, which is left out. */
const github = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url === `https://api.github.com/repos/DougBotAPP/dougbot/compare/${OLD}...${NEW}`) {
    return Response.json({
      ahead_by: 2,
      commits: [
        { commit: { message: "Chat: faster replies\n\nbody" }, parents: [{}] },
        { commit: { message: "Merge pull request #1" }, parents: [{}, {}] },
      ],
    });
  }
  return new Response("", { status: 404 });
}) as typeof fetch;

let t: TestServer | undefined;
beforeEach(() => resetServerUpdateCache());
afterEach(async () => {
  await t?.close();
  t = undefined;
});

test("DougBot's own site answers what it runs, with what changed since the asking server", async () => {
  t = await createTestServer({
    env: {
      PUBLIC_URL: "https://dougbot.app",
      DOUG_COMMIT: NEW,
      APP_VERSION: "2026.11.27.1",
      DOUG_BUILT_AT: "2026-11-27T12:00:00Z",
    },
    updateFetch: github,
  });
  const plain = await t.app.request("/api/server/latest");
  expect(plain.status).toBe(200);
  expect(plain.headers.get("access-control-allow-origin")).toBe("*");
  const plainEtag = plain.headers.get("etag");
  expect(plainEtag).toMatch(/^W\/"[0-9a-f]+"$/);
  expect(await plain.json()).toEqual({
    version: "2026.11.27.1",
    commit: NEW,
    date: "2026-11-27T12:00:00Z",
    notes: [],
    behind: null,
    howTo: {
      guideUrl: "https://dougbot.app/docs/install-on-a-server#upgrades",
      command: `cd "$(docker ps -a -f label=com.docker.compose.service=dougbot --format '{{.Label "com.docker.compose.project.working_dir"}}' | head -1)" && docker compose pull && docker compose up -d`,
    },
  });
  const plain304 = await t.app.request("/api/server/latest", { headers: { "if-none-match": plainEtag ?? "" } });
  expect(plain304.status).toBe(304);
  expect(plain304.headers.get("access-control-allow-origin")).toBe("*");
  const fromRes = await t.app.request(`/api/server/latest?from=${OLD}`);
  const fromEtag = fromRes.headers.get("etag");
  expect(fromEtag).toMatch(/^W\/"[0-9a-f]+"$/);
  expect(fromEtag).not.toBe(plainEtag);
  const from = await fromRes.json();
  expect(from).toMatchObject({ notes: ["Chat: faster replies"], behind: 2 });
  expect(
    (await t.app.request(`/api/server/latest?from=${OLD}`, { headers: { "if-none-match": fromEtag ?? "" } })).status,
  ).toBe(304);
  expect((await t.app.request("/api/server/latest?from=not-a-commit")).status).toBe(400);
});

test("any other server has no such answer", async () => {
  t = await createTestServer({ env: { DOUG_COMMIT: NEW } });
  expect((await t.app.request("/api/server/latest")).status).toBe(404);
});

test("the daily check keeps the answer, and only owners and admins see it until the server is updated", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", DOUG_COMMIT: OLD } });
  const server = t;
  const asked: string[] = [];
  const official = (async (input: string | URL | Request) => {
    asked.push(String(input));
    return Response.json({
      version: "2026.11.27.1",
      commit: NEW,
      date: "2026-11-27T12:00:00Z",
      notes: ["Chat: faster replies"],
      behind: 2,
      howTo: { guideUrl: "https://example.org/guide", command: "docker compose pull && docker compose up -d" },
    });
  }) as typeof fetch;

  const owner = browser(server);
  await signUp(owner, "owner@example.com");
  const { organization } = (await (await owner("/api/app/organizations", { json: { name: "Acme" } })).json()) as {
    organization: { id: string };
  };
  const admin = await joinByInvitation(server, owner, organization.id, "admin@example.com", { role: "admin" });
  const member = await joinByInvitation(server, owner, organization.id, "member@example.com");
  const me = async (b: typeof owner) => (await (await b("/api/app/me")).json()) as Record<string, unknown>;

  // Nothing heard yet: nobody sees anything.
  expect((await me(owner)).updateAvailable).toBeUndefined();

  const check = startServerUpdateCheck({
    db: server.db,
    config: { ...server.config, SERVER_UPDATE_URL: "https://dougbot.app" },
    log: quiet,
    fetch: official,
    timers: { set: () => 0, clear: () => {} },
  });
  if (!check) throw new Error("the check should be on");
  await check.look();
  expect(asked).toEqual([`https://dougbot.app/api/server/latest?from=${OLD}`]);
  // Once a day: a second look the same day asks nothing.
  await check.look();
  expect(asked).toHaveLength(1);

  const notice = {
    current: { version: null, commit: OLD },
    latest: { version: "2026.11.27.1", commit: NEW, date: "2026-11-27T12:00:00.000Z" },
    notes: ["Chat: faster replies"],
    howTo: { guideUrl: "https://example.org/guide", command: "docker compose pull && docker compose up -d" },
  };
  expect((await me(owner)).updateAvailable).toEqual(notice);
  expect((await me(admin)).updateAvailable).toEqual(notice);
  expect((await me(member)).updateAvailable).toBeUndefined();
  // /api/instance is public: it never says.
  expect(await (await server.app.request("/api/instance")).json()).not.toHaveProperty("updateAvailable");
});

test("off, and on DougBot's own servers, the check never starts", () => {
  const base = { SERVER_UPDATE_URL: "https://dougbot.app", DOUG_COMMIT: OLD };
  const db = {} as never;
  expect(
    startServerUpdateCheck({
      db,
      log: quiet,
      config: { ...base, SERVER_UPDATE_CHECK: "off", PUBLIC_URL: "https://chat.example.com" },
    }),
  ).toBeNull();
  expect(
    startServerUpdateCheck({
      db,
      log: quiet,
      config: { ...base, SERVER_UPDATE_CHECK: "on", PUBLIC_URL: "https://dougbot.app" },
    }),
  ).toBeNull();
});
