import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { fireDueRoutines } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["Feito."] }) });
});
afterEach(() => t.close());

const day = 86_400_000;
const date = (days: number) => new Date(Date.now() + days * day).toISOString().slice(0, 10);
const start = date(2);
const rule = { freq: "daily", times: ["09:00", "17:00"], timezone: "America/Sao_Paulo", start, count: 4 };
const first = `${start}T12:00:00.000Z`;
const second = `${start}T20:00:00.000Z`;
const third = `${date(3)}T12:00:00.000Z`;
const fourth = `${date(3)}T20:00:00.000Z`;
const tick = (iso: string) =>
  fireDueRoutines({ db: t.db, pubsub: t.adapters.pubsub }, new Date(Date.parse(iso) + 60_000));

async function setup(trigger: object = { type: "schedule", rule }) {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const created = await api("/routines", {
    json: { agentId, prompt: "Resuma o dia", target: { type: "channel", channelId }, trigger },
  });
  expect(created.status).toBe(201);
  const r = (await created.json()) as { id: string; nextRunAt: string; nextRuns: string[] };
  const path = `/routines/${r.id}`;
  const skip = (at = first, undo = false) => api(`${path}/skip`, { json: { at, undo } });
  const edit = (json: object) => api(path, { method: "PATCH", json });
  const reload = async () => {
    const { routines } = (await (await api("/routines")).json()) as { routines: { id: string }[] };
    return routines.find((item) => item.id === r.id);
  };
  return { owner, orgId, api, path, r, skip, edit, reload };
}

test("skip survives a fresh read and a manual run, omits only that instant and preserves the finite series", async () => {
  const { api, path, r, skip, reload } = await setup();
  expect(r.nextRuns).toEqual([first, second, third, fourth]);
  const sent = await skip();
  expect(sent.status).toBe(200);
  const saved = { active: true, skippedRunAt: first, nextRunAt: second, nextRuns: [second, third, fourth] };
  expect(await sent.json()).toMatchObject(saved);
  expect(await reload()).toMatchObject(saved);
  const range = (await (await api(`/calendar?from=${first}&to=${fourth}`)).json()) as {
    routines: { routineId: string; at: string }[];
  };
  expect(range.routines.filter((slot) => slot.routineId === r.id).map((slot) => slot.at)).toEqual([second, third]);

  expect((await api(`${path}/run`, { json: {} })).status).toBe(200);
  await t.drain();
  expect(await reload()).toMatchObject(saved);
  expect(await tick(first)).toBe(0);
  expect(await tick(second)).toBe(1);
  expect(await tick(second)).toBe(0);
  expect(await reload()).toMatchObject({
    active: true,
    skippedRunAt: null,
    nextRunAt: third,
    nextRuns: [third, fourth],
  });
  await t.drain();
  const runs = await t.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, r.id));
  expect(runs).toHaveLength(2);
  expect(runs).toContainEqual(expect.objectContaining({ trigger: "manual", status: "silent" }));
  expect(runs).toContainEqual(expect.objectContaining({ trigger: "schedule", at: new Date(second), status: "silent" }));
});

test("only editors can skip and undo, both tied to the displayed time even after edits and a pause", async () => {
  const { owner, orgId, r, path, api, skip, edit, reload } = await setup();
  const member = await joinByInvitation(t, owner, orgId, "ana@example.com");
  const forbidden = (undo: boolean) =>
    member(`/api/app/organizations/${orgId}${path}/skip`, { json: { at: first, undo } });
  expect((await forbidden(false)).status).toBe(403);
  expect((await skip(second)).status).toBe(409);
  expect((await skip()).status).toBe(200);
  expect((await forbidden(true)).status).toBe(403);
  expect((await skip()).status).toBe(409);
  expect((await skip(second)).status).toBe(409);
  expect((await skip(second, true)).status).toBe(409);
  const saved = { skippedRunAt: first, nextRunAt: second };
  expect(await (await edit({ name: "Outro nome" })).json()).toMatchObject(saved);
  expect(await (await edit({ trigger: { type: "schedule", rule } })).json()).toMatchObject(saved);
  const copy = await api(`${path}/duplicate`, { json: {} });
  const { id } = (await copy.json()) as { id: string };
  expect(await (await api(`/routines/${id}`, { method: "PATCH", json: { active: true } })).json()).toMatchObject({
    nextRunAt: first,
    skippedRunAt: null,
  });
  await edit({ active: false });
  expect((await skip(first, true)).status).toBe(409);
  expect(await (await edit({ active: true })).json()).toMatchObject(saved);
  expect((await skip(first, true)).status).toBe(200);
  expect(await reload()).toMatchObject({ id: r.id, active: true, skippedRunAt: null, nextRuns: r.nextRuns });
  expect((await skip(first, true)).status).toBe(409);
  expect((await skip()).status).toBe(200);
  await edit({ trigger: { type: "schedule", rule: { ...rule, times: ["10:00"] } } });
  expect(await reload()).toMatchObject({ skippedRunAt: null, nextRunAt: `${start}T13:00:00.000Z` });
  expect((await skip(first, true)).status).toBe(409);
  await edit({ trigger: { type: "schedule", rule } });
  expect(await reload()).toMatchObject({ skippedRunAt: null, nextRunAt: first });
});

test("two clients acting on the same preview skip and undo only once", async () => {
  const { skip, reload } = await setup();
  for (const undo of [false, true]) {
    const requests = await Promise.all([skip(first, undo), skip(first, undo)]);
    expect(requests.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await reload()).toMatchObject({
      active: true,
      nextRunAt: undo ? first : second,
      skippedRunAt: undo ? null : first,
    });
  }
});

test("a cron can be skipped, but a passed time, event, one-off or final occurrence cannot", async () => {
  const { r, skip, edit, reload } = await setup({ type: "schedule", phrase: "0 9-17/2 * * 1-5", timezone: "UTC" });
  expect(r.nextRuns).toHaveLength(4);
  expect((await skip(r.nextRunAt)).status).toBe(200);
  expect(await reload()).toMatchObject({ skippedRunAt: r.nextRunAt, nextRunAt: r.nextRuns[1] });
  const past = new Date(Date.now() - 1_000);
  await t.db.update(schema.routines).set({ skippedRunAt: past }).where(eq(schema.routines.id, r.id));
  expect((await skip(past.toISOString(), true)).status).toBe(409);
  expect(await reload()).toMatchObject({ skippedRunAt: null, nextRunAt: r.nextRuns[1] });
  for (const trigger of [
    { type: "event", event: "issue.created" },
    { type: "once", at: first, timezone: "UTC" },
    { type: "schedule", rule: { ...rule, count: 1 } },
  ]) {
    expect((await edit({ trigger })).status).toBe(200);
    expect((await skip()).status).toBe(409);
  }
  expect(await reload()).toMatchObject({ nextRunAt: first, nextRuns: [first] });
});

test("saving the agent's ronda keeps its skipped slot when the time is unchanged", async () => {
  const { api } = await setup();
  const agent = (await (await api("/agents", { json: { name: "Ada", handle: "ada" } })).json()) as { id: string };
  const save = () => api(`/agents/${agent.id}/ronda`, { method: "PUT", json: { schedule: "daily", timezone: "UTC" } });
  const { routineId, nextRunAt } = (await (await save()).json()) as { routineId: string; nextRunAt: string };
  const sent = await api(`/routines/${routineId}/skip`, { json: { at: nextRunAt, undo: false } });
  expect(sent.status).toBe(200);
  expect(await (await save()).json()).toMatchObject({
    routineId,
    nextRunAt: new Date(Date.parse(nextRunAt) + day).toISOString(),
  });
});
