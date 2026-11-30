import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

/** Internal CRM over HTTP (docs/adr/doug-0088-flexible-crm-boards.md). */

let t: TestServer;
afterEach(() => t?.close());

async function workspace(b: ReturnType<typeof browser>, name: string) {
  const res = await b("/api/app/organizations", { json: { name } });
  return ((await res.json()) as { organization: { id: string } }).organization.id;
}

test("CRM companies, contacts, duplicate detection, merge, CSV round-trip, and org isolation", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const orgId = await workspace(owner, "Acme CRM");
  const base = `/api/app/organizations/${orgId}`;
  const crm = `${base}/crm`;
  const member = await joinByInvitation(t, owner, orgId, "bia@example.com");

  // Company CRUD
  const madeCo = await member(`${crm}/companies`, {
    json: { name: "NuvemBR", domain: "nuvembr.test", segment: "Cloud" },
  });
  expect(madeCo.status).toBe(201);
  const company = (await madeCo.json()) as { id: string; name: string };

  expect((await member(`${crm}/companies?q=Nuvem`)).json()).resolves.toMatchObject({
    total: 1,
    companies: [{ id: company.id, name: "NuvemBR" }],
  });
  expect((await member(`${crm}/companies/${company.id}`, { method: "PATCH", json: { segment: "SaaS" } })).status).toBe(
    200,
  );
  expect((await (await member(`${crm}/companies/${company.id}`)).json()) as { segment: string }).toMatchObject({
    segment: "SaaS",
  });

  // Contact CRUD + duplicate check + dedupe error/allow + merge
  const c1Res = await member(`${crm}/contacts`, {
    json: {
      name: "=EVIL() Carlos",
      companyId: company.id,
      email: "carlos@nuvembr.test",
      phone: "+55 11 98888-1111",
      tags: ["enterprise"],
    },
  });
  expect(c1Res.status).toBe(201);
  const c1 = (await c1Res.json()) as { id: string };

  const dupRes = await member(`${crm}/contacts/duplicates?phone=11988881111`);
  expect(dupRes.status).toBe(200);
  expect(await dupRes.json()).toMatchObject({ contacts: [{ id: c1.id }] });

  const conflictRes = await member(`${crm}/contacts`, {
    json: { name: "Carlos Outro", email: "CARLOS@nuvembr.test", dedupe: "error" },
  });
  expect(conflictRes.status).toBe(409);

  const c2Res = await member(`${crm}/contacts`, {
    json: { name: "Carlos Secundário", source: "whatsapp", tags: ["inbound"], dedupe: "allow" },
  });
  expect(c2Res.status).toBe(201);
  const c2 = (await c2Res.json()) as { id: string };

  const mergeRes = await member(`${crm}/contacts/${c2.id}/merge`, { json: { targetId: c1.id } });
  expect(mergeRes.status).toBe(200);
  expect(await mergeRes.json()).toMatchObject({
    id: c1.id,
    source: "whatsapp",
    tags: expect.arrayContaining(["enterprise", "inbound"]),
  });
  expect((await member(`${crm}/contacts/${c2.id}`)).status).toBe(404);

  // CSV export (formula neutralized) + CSV import
  const csvRes = await member(`${crm}/contacts/export.csv`);
  expect(csvRes.status).toBe(200);
  expect(csvRes.headers.get("content-type")).toContain("text/csv");
  expect(await csvRes.text()).toContain("'=EVIL() Carlos");

  const importRes = await member(`${crm}/contacts/import-csv`, {
    json: { csv: "name,email,company\nJulia Costa,julia@sol.test,Sol Tech\n", dedupe: "merge" },
  });
  expect(importRes.status).toBe(200);
  expect(await importRes.json()).toEqual({ created: 1, merged: 0, skipped: 0, errors: [] });

  // Cross-organization isolation
  const stranger = browser(t);
  await signUp(stranger, "ze@example.com");
  expect((await stranger(`${crm}/contacts/${c1.id}`)).status).toBe(403);
  const otherOrg = await workspace(stranger, "Outra Org");
  expect((await stranger(`/api/app/organizations/${otherOrg}/crm/contacts/${c1.id}`)).status).toBe(404);

  // Clean delete
  expect((await owner(`${crm}/contacts/${c1.id}`, { method: "DELETE" })).status).toBe(204);
  expect((await owner(`${crm}/companies/${company.id}`, { method: "DELETE" })).status).toBe(204);
});
