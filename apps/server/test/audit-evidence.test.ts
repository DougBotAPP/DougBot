import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import { readZip } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

// docs/adr/doug-0152-auditable-ai-governance.md, part 3.

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

test("the evidence pack: auditors download a ZIP and the download is on the trail; members get 403", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}/audit`;

  const overview = await owner(`${base}/evidence?locale=pt-BR`);
  expect(overview.status).toBe(200);
  const body = (await overview.json()) as {
    controls: { id: string; support: string; how: string; evidenced: boolean }[];
    integrity: { available: boolean };
    unavailable: string[];
    maxDays: number;
  };
  expect(body.integrity).toEqual({ available: false });
  expect(body.unavailable).toContain("inventory.json");
  expect(body.controls.find((c) => c.id === "A.6.2.6")?.how).toContain("registrado");
  expect(body.controls.find((c) => c.id === "A.4.2")?.evidenced).toBe(false);

  const today = new Date().toISOString().slice(0, 10);
  const res = await owner(`${base}/evidence-pack?from=2026-01-01&to=${today}&locale=en`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/zip");
  expect(res.headers.get("content-disposition")).toContain(".zip");
  const files = readZip(new Uint8Array(await res.arrayBuffer()), { maxFiles: 100, maxBytes: 50_000_000 });
  const names = files.map((f) => f.path);
  expect(names).toContain("manifest.json");
  expect(names).toContain("audit-trail.csv");
  expect(names).toContain("soa.md");

  const [row] = await t.db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, "audit.evidence_pack")));
  expect(row?.details).toMatchObject({ signed: false, manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

  expect((await owner(`${base}/evidence-pack?from=2024-01-01&to=2026-01-01`)).status).toBe(400);
  expect((await owner(`${base}/evidence-pack?from=2026-02-01&to=2026-01-01`)).status).toBe(400);

  const member = browser(t);
  await signUp(member, "ana@example.com");
  const { url } = (await (
    await owner(`/api/app/organizations/${orgId}/invitations`, { json: { email: "ana@example.com", role: "member" } })
  ).json()) as { url: string };
  await member(`/api/app/invitations/${url.split("/invite/")[1]}/accept`, { json: {} });
  expect((await member(`${base}/evidence`)).status).toBe(403);
  expect((await member(`${base}/evidence-pack?from=2026-01-01&to=2026-01-31`)).status).toBe(403);
});
