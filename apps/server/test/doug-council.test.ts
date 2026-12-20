import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => await t?.close());

test("a council stays with its signed-in requester across workspaces, checks consent and prevents concurrent submissions", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const ana = browser(t),
    bia = browser(t);
  const base = "/api/app/doug-central/councils";
  expect((await ana(base)).status).toBe(401);
  await signUp(ana, "ana@example.com");
  await signUp(bia, "bia@example.com");
  for (const name of ["Home", "Work"])
    expect((await ana("/api/app/organizations", { json: { name, finished: true } })).ok).toBe(true);
  const board = await ana(base);
  expect(board.status).toBe(200);
  const { candidates, councils } = (await board.json()) as {
    candidates: { agentId: string; orgId: string; model: string }[];
    councils: unknown[];
  };
  expect(councils).toHaveLength(0);
  expect(candidates.length).toBeGreaterThanOrEqual(2);
  const members = Array.from(
    new Map(candidates.map((a) => [a.orgId, { orgId: a.orgId, agentId: a.agentId, model: a.model }])).values(),
  );
  expect(members).toHaveLength(2);
  const json = { question: "Should we travel?", members, shareOpinions: true };
  expect((await ana(base, { json, origin: null })).status).toBe(403);
  expect((await ana(base, { json: { ...json, question: " " } })).status).toBe(400);
  expect((await ana(base, { json: { ...json, members: members.slice(0, 1) } })).status).toBe(400);
  expect((await ana(base, { json: { ...json, shareOpinions: false } })).status).toBe(403);
  expect((await bia(base, { json })).status).toBe(403);
  const stale = members.map((m) => ({ ...m, model: "obsolete" }));
  expect((await ana(base, { json: { ...json, members: stale } })).status).toBe(409);
  expect(await (await ana(base)).json()).toMatchObject({ councils: [] });
  const replies = await Promise.all([ana(base, { json }), ana(base, { json })]);
  expect(replies.map((r) => r.status).sort()).toEqual([202, 409]);
  const saved = (await replies.find((r) => r.ok)?.json()) as { id: string; status: string };
  expect(saved.status).toBe("queued");
  expect(await (await bia(base)).json()).toMatchObject({ councils: [] });
  const cancel = `${base}/${saved.id}/cancel`;
  expect((await bia(cancel, { json: {} })).status).toBe(404);
  expect(await (await ana(cancel, { json: {} })).json()).toMatchObject({ status: "cancelled" });
  expect((await ana(base, { json })).status).toBe(202);
}, 45000);
