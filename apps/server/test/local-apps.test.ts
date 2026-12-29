import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createApiKeyConnection, createArtifact, STARTER_APPS } from "@dougbot/engine";
import { fakeGithubMcp } from "../../../packages/engine/test/fake-mcp";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t?.close());

test("enabled by default; disabled when LOCAL_APPS=false reports localApps=false and local-apps routes return 404", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", LOCAL_APPS: "false" } });

  const owner = browser(t);
  await signUp(owner, "owner-off@example.com");
  const { orgId } = await seedOrg(owner);

  const authConfig = (await (await owner("/api/app/auth-config")).json()) as { localApps: boolean };
  expect(authConfig.localApps).toBe(false);

  const base = `/api/app/organizations/${orgId}/local-apps`;
  const appId = "la_starter_ledger__";

  for (const [method, path, payload] of [
    ["GET", base, undefined],
    ["POST", base, { artifactId: crypto.randomUUID() }],
    ["GET", `${base}/${appId}`, undefined],
    ["PATCH", `${base}/${appId}`, { name: "Renamed" }],
    ["DELETE", `${base}/${appId}`, undefined],
    ["POST", `${base}/${appId}/restore`, {}],
    ["GET", `${base}/${appId}/document`, undefined],
  ] as const) {
    const res = await owner(path, method === "GET" || method === "DELETE" ? { method } : { method, json: payload });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: "local_apps.off", message: "Mini-apps are disabled on this server" },
    });
  }

  const rpcRes = await owner(`${base}/${appId}/rpc`, {
    json: { method: "dougbot/state/keys", params: {} },
  });
  expect(rpcRes.status).toBe(404);
  expect(await rpcRes.json()).toEqual({
    ok: false,
    error: { code: "not_found", message: "Mini-apps are disabled on this server" },
  });
});

test("HTTP CRUD, auth/CSRF, Cache-Control on /document, starter restore, and RPC state & connectors", async () => {
  const fakeMcp = fakeGithubMcp();
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, mcpConnect: fakeMcp.connect });

  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const authConfig = (await (await owner("/api/app/auth-config")).json()) as { localApps: boolean };
  expect(authConfig.localApps).toBe(true);
  const meJson = (await (await owner("/api/app/me")).json()) as { user: { id: string } };
  const ownerId = meJson.user.id;
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");

  const stranger = browser(t);
  await signUp(stranger, "stranger@example.com");

  const base = `/api/app/organizations/${orgId}/local-apps`;

  // Unauthenticated or cross-org access is rejected.
  const anon = browser(t);
  expect((await anon(base)).status).toBe(401);
  expect((await stranger(base)).status).toBe(403);

  // Listing seeds all 4 starter apps.
  const listRes = await owner(base);
  expect(listRes.status).toBe(200);
  const listJson = (await listRes.json()) as { apps: Array<{ id: string; sample: boolean }> };
  expect(listJson.apps).toHaveLength(STARTER_APPS.length);
  expect(listJson.apps.every((a) => a.sample)).toBe(true);

  // Create an HTML artifact with declared `uses` and save it as a mini-app.
  const art = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
    title: "PR Status Board",
    channelId,
    content: {
      kind: "html",
      html: "<!doctype html><h1>PRs</h1>",
      uses: ["state", "github:pull_request_read"],
    },
  });

  const savedRes = await owner(base, { json: { artifactId: art.id } });
  expect(savedRes.status).toBe(201);
  const saved = (await savedRes.json()) as { app: { id: string; name: string }; created: boolean };
  expect(saved.created).toBe(true);
  expect(saved.app.name).toBe("PR Status Board");

  // Repeat save is idempotent (200).
  const repeatRes = await owner(base, { json: { artifactId: art.id } });
  expect(repeatRes.status).toBe(200);
  expect(((await repeatRes.json()) as { app: { id: string }; created: boolean }).created).toBe(false);

  // Rename and pin version.
  const patched = await owner(`${base}/${saved.app.id}`, {
    method: "PATCH",
    json: { name: "Release Dashboard", pinnedRev: 1 },
  });
  expect(patched.status).toBe(200);
  expect(((await patched.json()) as { app: { name: string; pinnedRev: number | null } }).app).toMatchObject({
    name: "Release Dashboard",
    pinnedRev: 1,
  });

  // Other member in the same public channel can read document with no-store Cache-Control.
  const docRes = await member(`${base}/${saved.app.id}/document`);
  expect(docRes.status).toBe(200);
  expect(docRes.headers.get("cache-control")).toBe("private, no-store");
  const docJson = (await docRes.json()) as {
    document: { html: string; rev: number; can: { state: boolean; connectors: boolean } };
  };
  expect(docJson.document.html).toContain("<h1>PRs</h1>");
  expect(docJson.document.can).toEqual({ state: true, connectors: true });

  // Non-owner member cannot rename/remove owner's app.
  expect((await member(`${base}/${saved.app.id}`, { method: "PATCH", json: { name: "Oops" } })).status).toBe(403);
  expect((await member(`${base}/${saved.app.id}`, { method: "DELETE" })).status).toBe(403);

  // State RPC over HTTP works per caller.
  expect(
    await (
      await owner(`${base}/${saved.app.id}/rpc`, {
        json: { method: "dougbot/state/set", params: { key: "view", value: "compact" } },
      })
    ).json(),
  ).toEqual({ ok: true, result: { key: "view", saved: true } });

  expect(
    await (
      await owner(`${base}/${saved.app.id}/rpc`, {
        json: { method: "dougbot/state/get", params: { key: "view" } },
      })
    ).json(),
  ).toEqual({ ok: true, result: { value: "compact" } });

  // Starter sample RPC is forbidden over HTTP, while deleting and restoring a starter works.
  const starterRpc = await owner(`${base}/la_starter_ledger__/rpc`, {
    json: { method: "dougbot/state/keys", params: {} },
  });
  expect(starterRpc.status).toBe(403);

  expect((await owner(`${base}/la_starter_ledger__`, { method: "DELETE" })).status).toBe(200);
  const afterStarterDelete = (await (await owner(base)).json()) as { apps: Array<{ id: string }> };
  expect(afterStarterDelete.apps.some((a) => a.id === "la_starter_ledger__")).toBe(false);

  const restored = await owner(`${base}/la_starter_ledger__/restore`, { json: {} });
  expect(restored.status).toBe(200);
  expect(((await restored.json()) as { app: { id: string } }).app.id).toBe("la_starter_ledger__");

  // Connector call end-to-end via MCP without leaking credentials.
  const ghSecret = "ghp_serverIntegrationSecret_12345";
  await createApiKeyConnection(
    { db: t.db, keyWrappers: [t.adapters.keyWrapper], publicUrl: t.config.PUBLIC_URL },
    ownerId,
    orgId,
    { connector: "github", apiKey: ghSecret },
  );

  const callRes = await member(`${base}/${saved.app.id}/rpc`, {
    json: {
      method: "dougbot/connectors/call",
      params: { connector: "github", tool: "pull_request_read", args: { owner: "acme", repo: "app", pullNumber: 9 } },
    },
  });
  expect(callRes.status).toBe(200);
  expect(await callRes.json()).toEqual({ ok: true, result: "PR #9: fix token refresh (checks passing)" });

  // Undeclared tool returns 403.
  const deniedRes = await member(`${base}/${saved.app.id}/rpc`, {
    json: {
      method: "dougbot/connectors/call",
      params: { connector: "github", tool: "merge_pull_request", args: { owner: "acme", repo: "app", pullNumber: 9 } },
    },
  });
  expect(deniedRes.status).toBe(403);
});

test("private OpenAPI routes: slug-check, scan, publish authority & hash verification, rollback, access, pause, preview DB, users/invites/sessions, errors, and bindings", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", LOCAL_APPS: "true" } });

  const owner = browser(t);
  await signUp(owner, "publisher@example.com");
  const authConfig = (await (await owner("/api/app/auth-config")).json()) as {
    localApps: boolean;
    appsHosting: boolean;
    appsDomain: string | null;
    appsHostPrefix: string | null;
  };
  expect(authConfig.localApps).toBe(true);
  expect(authConfig.appsHosting).toBe(true);
  expect(authConfig.appsDomain).toBeNull();
  expect(authConfig.appsHostPrefix).toBeNull();

  const { orgId, channelId, agentId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "teammate@example.com");
  const meMember = (await (await member("/api/app/me")).json()) as { user: { id: string } };
  const base = `/api/app/organizations/${orgId}/local-apps`;

  const art = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
    title: "Customer Feedback",
    channelId,
    content: {
      kind: "html",
      html: "<!doctype html><h1>Feedback v1</h1>",
      uses: ["state"],
    },
  });
  const savedRes = await owner(base, {
    json: {
      artifactId: art.id,
      name: "Customer Feedback",
      manifest: {
        version: 1,
        uses: ["state"],
        collections: [
          {
            name: "entries",
            preset: "shared",
            fields: { title: "string", score: "number" },
          },
        ],
      },
    },
  });
  expect(savedRes.status).toBe(201);
  const { app } = (await savedRes.json()) as { app: { id: string; canPublish: boolean } };
  expect(app.canPublish).toBe(true);

  // Slug availability checks.
  const okSlug = await (await owner(`${base}/slug-check?slug=feedback-hub&appId=${app.id}`)).json();
  expect(okSlug).toEqual({ slug: "feedback-hub", available: true, reason: null });
  const badSlug = await (await owner(`${base}/slug-check?slug=api`)).json();
  expect(badSlug).toEqual({ slug: "api", available: false, reason: "invalid" });

  // Security preflight scan returns sha256.
  const scanRes = await owner(`${base}/${app.id}/scan`, { json: { rev: 1, visibility: "public" } });
  expect(scanRes.status).toBe(200);
  const { report } = (await scanRes.json()) as { report: { ok: boolean; htmlSha256: string } };
  expect(report.ok).toBe(true);
  expect(report.htmlSha256).toMatch(/^[0-9a-f]{64}$/);

  // Non-owner/non-admin member cannot publish (403).
  const memberPub = await member(`${base}/${app.id}/publish`, {
    json: { rev: 1, htmlSha256: report.htmlSha256, slug: "feedback-hub", visibility: "public" },
  });
  expect(memberPub.status).toBe(403);

  // Mismatched htmlSha256 is rejected with 409 hash_mismatch.
  const wrongHash = await owner(`${base}/${app.id}/publish`, {
    json: { rev: 1, htmlSha256: "0".repeat(64), slug: "feedback-hub", visibility: "public" },
  });
  expect(wrongHash.status).toBe(409);

  t.config.APPS_HOSTING = false;
  expect((await owner(`${base}/${app.id}/publish`, { json: { rev: 1, htmlSha256: "0".repeat(64) } })).status).toBe(404);
  t.config.APPS_HOSTING = true;
  // Owner publishes release #1.
  const pub1 = await owner(`${base}/${app.id}/publish`, {
    json: {
      rev: 1,
      htmlSha256: report.htmlSha256,
      slug: "feedback-hub",
      visibility: "public",
      authPolicy: "optional",
      acknowledgeWarnings: true,
    },
  });
  expect(pub1.status).toBe(200);
  const pub1Json = (await pub1.json()) as { release: { n: number; rev: number }; app: { site: { slug: string } } };
  expect(pub1Json.release.n).toBe(1);
  expect(pub1Json.app.site.slug).toBe("feedback-hub");

  // Publish release #2 then rollback to release #1.
  const pub2 = await owner(`${base}/${app.id}/publish`, {
    json: {
      rev: 1,
      htmlSha256: report.htmlSha256,
      slug: "feedback-hub",
      visibility: "public",
      acknowledgeWarnings: true,
    },
  });
  expect(pub2.status).toBe(200);

  const rels = (await (await owner(`${base}/${app.id}/releases`)).json()) as { releases: Array<{ n: number }> };
  expect(rels.releases.map((r) => r.n)).toEqual([2, 1]);

  const rb = await owner(`${base}/${app.id}/rollback`, { json: { releaseN: 1 } });
  expect(rb.status).toBe(200);
  expect(((await rb.json()) as { release: { n: number } }).release.n).toBe(1);

  // Access update + readback.
  const patchAccess = await owner(`${base}/${app.id}/access`, {
    method: "PATCH",
    json: { entries: [{ subjectType: "user", subjectId: meMember.user.id, role: "use" }] },
  });
  expect(patchAccess.status).toBe(200);
  const gotAccess = (await (await owner(`${base}/${app.id}/access`)).json()) as {
    entries: Array<{ subjectType: string; subjectId: string }>;
  };
  expect(gotAccess.entries).toHaveLength(1);
  expect(gotAccess.entries[0]?.subjectId).toBe(meMember.user.id);

  // Pause & resume.
  const paused = (await (
    await owner(`${base}/${app.id}/pause`, { method: "PATCH", json: { paused: true } })
  ).json()) as {
    site: { pausedAt: string | null };
  };
  expect(paused.site.pausedAt).not.toBeNull();
  const resumed = (await (
    await owner(`${base}/${app.id}/pause`, { method: "PATCH", json: { paused: false } })
  ).json()) as {
    site: { pausedAt: string | null };
  };
  expect(resumed.site.pausedAt).toBeNull();

  expect(
    (await member(`${base}/${app.id}/preview/db/list`, { json: { collection: "entries", env: "live" } })).status,
  ).toBe(403);
  // Collections & preview DB CRUD + aggregate.
  const cols = (await (await owner(`${base}/${app.id}/collections?env=draft`)).json()) as {
    collections: Array<{ name: string }>;
  };
  expect(cols.collections.map((c) => c.name)).toEqual(["entries"]);

  const createdRec = (await (
    await owner(`${base}/${app.id}/preview/db/create`, {
      json: { collection: "entries", data: { title: "Great UX", score: 5 } },
    })
  ).json()) as { ok: true; result: { id: string; version: number } };
  expect(createdRec.ok).toBe(true);

  const listed = (await (
    await owner(`${base}/${app.id}/preview/db/list`, { json: { collection: "entries" } })
  ).json()) as { ok: true; result: { records: Array<{ id: string }> } };
  expect(listed.result.records).toHaveLength(1);

  const updatedRec = (await (
    await owner(`${base}/${app.id}/preview/db/update`, {
      json: { collection: "entries", id: createdRec.result.id, ifVersion: 1, data: { score: 10 } },
    })
  ).json()) as { ok: true; result: { version: number; data: { score: number } } };
  expect(updatedRec.result.data.score).toBe(10);

  const agg = (await (
    await owner(`${base}/${app.id}/preview/db/aggregate`, {
      json: { collection: "entries", aggregate: { op: "sum", field: "score" } },
    })
  ).json()) as { ok: true; result: { value: number } };
  expect(agg.result.value).toBe(10);

  const del = await owner(`${base}/${app.id}/preview/db/delete`, {
    json: { collection: "entries", id: createdRec.result.id, ifVersion: 2 },
  });
  expect(del.status).toBe(200);

  // Invites, users, and session revocation.
  const invRes = await owner(`${base}/${app.id}/invites`, { json: { email: "guest@partner.com" } });
  expect(invRes.status).toBe(201);
  const invJson = (await invRes.json()) as { invite: { email: string }; token: string };
  expect(invJson.invite.email).toBe("guest@partner.com");
  expect(invJson.token.length).toBeGreaterThan(10);

  const appUserId = crypto.randomUUID();
  await t.db.insert(schema.localAppUsers).values({ orgId, appId: app.id, id: appUserId, kind: "external" });
  const [site] = await t.db.select().from(schema.localAppSites).where(eq(schema.localAppSites.appId, app.id));
  if (!site) throw new Error("Missing published site");
  const active = crypto.randomUUID();
  for (const [id, epoch, ttl] of [
    [active, site.accessEpoch, 60_000],
    [crypto.randomUUID(), site.accessEpoch - 1, 60_000],
    [crypto.randomUUID(), site.accessEpoch, -60_000],
  ] as const) {
    await t.db.insert(schema.localAppSessions).values({
      orgId,
      appId: app.id,
      id,
      appUserId,
      tokenHash: crypto.randomUUID(),
      accessEpoch: epoch,
      expiresAt: new Date(Date.now() + ttl),
    });
  }
  const usersJson = (await (await owner(`${base}/${app.id}/users`)).json()) as {
    users: unknown[];
    invites: Array<{ email: string }>;
    sessions: unknown[];
  };
  expect(usersJson.invites).toHaveLength(1);
  expect(usersJson.sessions).toMatchObject([{ id: active }]);
  expect(await (await owner(`${base}/${app.id}/sessions/${active}`, { method: "DELETE" })).json()).toEqual({
    revoked: true,
  });

  const revokeRes = await owner(`${base}/${app.id}/sessions/${crypto.randomUUID()}`, { method: "DELETE" });
  expect(revokeRes.status).toBe(200);
  expect(await revokeRes.json()).toEqual({ revoked: false });

  // Errors report + listing.
  expect(
    (
      await owner(`${base}/${app.id}/errors`, {
        json: { rev: 1, message: "ReferenceError: chart is not defined", stack: "at app:12:4" },
      })
    ).status,
  ).toBe(200);
  const errsJson = (await (await owner(`${base}/${app.id}/errors`)).json()) as {
    errors: Array<{ message: string; occurrences: number }>;
  };
  expect(errsJson.errors).toHaveLength(1);
  expect(errsJson.errors[0]?.message).toContain("chart is not defined");

  // Bindings list (empty initially).
  const bindingsJson = (await (await owner(`${base}/${app.id}/bindings`)).json()) as { bindings: unknown[] };
  expect(bindingsJson.bindings).toEqual([]);

  // Unpublish takes app offline.
  const unpub = await owner(`${base}/${app.id}/unpublish`, { json: {} });
  expect(unpub.status).toBe(200);
  expect(await unpub.json()).toEqual({ unpublished: true });
});

test("preview/db/:op enforces live publisher check and avoids loading local_app_versions", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", APPS_HOSTING: "true" } });
  const owner = browser(t);
  await signUp(owner, "la-preview-owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "la-preview-member@example.com");
  const base = `/api/app/organizations/${orgId}/local-apps`;

  const html = "<!doctype html><h1>Items</h1>";
  const art = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
    title: "Items App",
    channelId,
    content: { kind: "html", html, uses: ["state"] },
  });
  const manifest = {
    version: 1,
    uses: ["state"],
    collections: [{ name: "items", preset: "shared", fields: { title: "string" } }],
  };
  const saved = (await (await owner(base, { json: { artifactId: art.id, manifest } })).json()) as {
    app: { id: string };
  };
  const { report } = (await (await owner(`${base}/${saved.app.id}/scan`, { json: { rev: 1 } })).json()) as {
    report: { htmlSha256: string };
  };
  expect(
    (
      await owner(`${base}/${saved.app.id}/publish`, {
        json: {
          rev: 1,
          htmlSha256: report.htmlSha256,
          slug: "items-preview-app",
          visibility: "workspace",
          authPolicy: "required",
          acknowledgeWarnings: true,
        },
      })
    ).status,
  ).toBe(200);

  // Non-publisher member can query draft preview, but is refused (403) on live env.
  expect(
    (await member(`${base}/${saved.app.id}/preview/db/list`, { json: { collection: "items", env: "draft" } })).status,
  ).toBe(200);
  expect(
    (await member(`${base}/${saved.app.id}/preview/db/list`, { json: { collection: "items", env: "live" } })).status,
  ).toBe(403);

  // Owner live preview/db/list succeeds without querying local_app_versions.
  const raw = (t.db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
  const origQuery = raw.query.bind(raw);
  const queries: string[] = [];
  raw.query = async (...args: unknown[]) => {
    queries.push(String(args[0] ?? ""));
    return origQuery(...args);
  };
  try {
    const res = await owner(`${base}/${saved.app.id}/preview/db/list`, {
      json: { collection: "items", env: "live" },
    });
    expect(res.status).toBe(200);
    expect(queries.some((q) => q.includes("local_app_versions"))).toBe(false);
  } finally {
    raw.query = origQuery;
  }
});
