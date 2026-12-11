import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { schema } from "@dougbot/db";
import { postPersonMessage, setTabLink, tabLinkOf } from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * Sessions side by side on several tabs (docs/adr/doug-0079-person-browser.md, addendum 2026-12-11): every open panel
 * keeps its own link, a run acts only in the tab its message came from, and a message typed in one tab's panel never
 * joins the run another tab's message started.
 */

setDefaultTimeout(30_000);

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });
const TAB_A = "0b6f8f9e-1c1a-4f7e-9a39-6f2a3c1d0a01";
const TAB_B = "0b6f8f9e-1c1a-4f7e-9a39-6f2a3c1d0b02";

test("every open panel keeps its own link; a run asks for its own panel's and never another's", async () => {
  f = await setup();
  const org = f.org.id;
  const me = f.owner.id;
  const now = Date.now();
  await setTabLink(f.db, { orgId: org, userId: me, link: { linkId: TAB_A, allowed: true, mode: "auto" } }, now);
  await setTabLink(
    f.db,
    { orgId: org, userId: me, link: { linkId: TAB_B, allowed: false, mode: "approve", front: true } },
    now + 10,
  );
  // Both alive: each one by its id.
  expect((await tabLinkOf(f.db, org, me, now + 20, TAB_A))?.linkId).toBe(TAB_A);
  expect((await tabLinkOf(f.db, org, me, now + 20, TAB_B))?.linkId).toBe(TAB_B);
  // A run from elsewhere (no panel of its own) takes the panel in front.
  expect((await tabLinkOf(f.db, org, me, now + 20))?.linkId).toBe(TAB_B);
  // A beat from A again keeps B: only A's row was replaced.
  await setTabLink(f.db, { orgId: org, userId: me, link: { linkId: TAB_A, allowed: true, mode: "auto" } }, now + 30);
  expect((await tabLinkOf(f.db, org, me, now + 40, TAB_B))?.linkId).toBe(TAB_B);
  // A panel whose link is gone is gone for its run: no other tab stands in for it.
  expect(await tabLinkOf(f.db, org, me, now + 40, "0b6f8f9e-1c1a-4f7e-9a39-6f2a3c1d0c03")).toBeNull();
  // Someone else's panels are never this person's.
  expect(await tabLinkOf(f.db, org, "00000000-0000-4000-8000-000000000099", now + 40)).toBeNull();
});

test("a message typed in another tab's panel starts its own run beside the first; the same tab's joins it", async () => {
  f = await setup();
  const say = (body: string, tabLink: string) =>
    postPersonMessage(deps(), f.owner.id, f.org.id, f.general.id, { body, fromBrowser: true, tabLink });
  const first = await say("@dev testa o checkout em low", TAB_A);
  expect(first.meta?.tabLink).toBe(TAB_A);
  const runs = () => f.db.select().from(schema.agentRuns).orderBy(schema.agentRuns.createdAt);
  expect((await runs()).length).toBe(1);

  await say("@dev testa o checkout em max", TAB_B);
  const two = await runs();
  expect(two.length).toBe(2);
  expect(new Set(two.map((r) => r.agentId)).size).toBe(1);

  // A follow-up in tab A reaches tab A's run, not a third one.
  await say("@dev e o cupom também", TAB_A);
  expect((await runs()).length).toBe(2);
});

test("a tab link is kept only on a message from the panel, and only as an id", async () => {
  f = await setup();
  const fromApp = await postPersonMessage(deps(), f.owner.id, f.org.id, f.general.id, {
    body: "@dev oi",
    tabLink: TAB_A,
  });
  expect(fromApp.meta?.tabLink).toBeUndefined();
  const junk = await postPersonMessage(deps(), f.owner.id, f.org.id, f.general.id, {
    body: "@dev oi de novo",
    fromBrowser: true,
    tabLink: "not a uuid",
  });
  expect(junk.meta?.tabLink).toBeUndefined();
});
