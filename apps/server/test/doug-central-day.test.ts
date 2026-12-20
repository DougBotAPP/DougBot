import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

let server: TestServer | undefined;
afterEach(async () => {
  const current = server;
  server = undefined;
  await current?.close();
});

const day = "/api/app/doug-central/day";
const from = "2026-11-01T04:00:00Z";
const to = "2026-11-02T05:00:00Z";
const read = `${day}?from=${from}&to=${to}`;
const complete = "/api/app/doug-central/tasks/complete";

test("the session alone selects the queue on a 25-hour day and CSRF guards completion", async () => {
  server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const ana = browser(server);
  expect((await ana(read)).status).toBe(401);
  expect((await ana(complete, { json: {} })).status).toBe(401);
  await signUp(ana, "ana@example.com");
  for (const range of [
    "",
    "from=2026-11-01&to=2026-11-02",
    `from=${to}&to=${from}`,
    `from=${from}&to=2027-01-01T00:00:00Z`,
  ]) {
    expect((await ana(`${day}?${range}`)).status).toBe(400);
  }
  const me = (await (await ana("/api/app/me")).json()) as { user: { id: string } };
  const created = await ana("/api/app/organizations", { json: { name: "Atelier" } });
  const orgId = ((await created.json()) as { organization: { id: string } }).organization.id;
  const bia = await joinByInvitation(server, ana, orgId, "bia@example.com");
  const issue = await ana(`/api/app/organizations/${orgId}/issues`, {
    json: { title: "Proof", assignees: [{ type: "person", id: me.user.id }] },
  });
  expect(issue.status).toBe(201);
  const { id } = (await issue.json()) as { id: string };
  const json = { orgId, id };
  const empty = { tasks: [], events: [], unavailable: [] };
  expect(await (await bia(`${read}&userId=${me.user.id}`)).json()).toEqual(empty);
  expect((await bia(complete, { json: { ...json, userId: me.user.id } })).status).toBe(404);
  expect((await ana(complete, { json, origin: "https://evil.example" })).status).toBe(403);
  expect((await ana(complete, { json: { orgId, id: "1" } })).status).toBe(400);
  expect(await (await ana(read)).json()).toEqual({
    ...empty,
    tasks: [
      { ...json, title: "Proof", number: 1, status: "todo", priority: "normal", dueDate: null, canComplete: true },
    ],
  });
  expect(await (await ana(complete, { json })).json()).toEqual(json);
  expect(await (await ana(read)).json()).toEqual(empty);
});
