import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ApprovalPortals, createFakeApprovalPortal, createMemoryBlobStore } from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  bridgeWorkspace,
  createEmbeddedApprovalPortal,
  createOrganization,
  createWorkspacePortals,
  portalEmbeddedOf,
  portalOf,
  portalsWithoutFinance,
  portalTasksTick,
} from "../src";
import { setup } from "./fixtures";

type Workspace = Awaited<ReturnType<typeof setup>>;
let f: Workspace;
let first: string;
let second: string;

beforeEach(async () => {
  f = await setup();
  first = f.org.id;
  second = (await createOrganization(f.db, f.owner.id, { name: "Padaria Sol" })).organization.id;
});
afterEach(async () => {
  await f?.close();
});

const portals = (bridge: ReturnType<typeof createFakeApprovalPortal> | null = null): ApprovalPortals => {
  const blobs = createMemoryBlobStore();
  return createWorkspacePortals({
    db: f.db,
    bridge,
    own: (orgId) =>
      createEmbeddedApprovalPortal({ db: f.db, orgId, blobs, publicUrl: "https://doug.test", secret: "s".repeat(48) }),
  });
};
const inWorkspace = async (source: ApprovalPortals, orgId: string) => {
  const portal = await portalOf(f.db, source, orgId);
  if (!portal) throw new Error("no portal");
  return portal;
};
const tasksOf = async (orgId: string) =>
  (
    await f.db
      .select({ title: schema.issues.title })
      .from(schema.issues)
      .where(and(eq(schema.issues.orgId, orgId), sql`${schema.issues.source}->>'type' = 'portal'`))
  ).map((row) => row.title);

describe("every workspace has a portal (docs/adr/doug-0214-every-workspace-has-gestao.md)", () => {
  test("each reads and changes its own board alone, by id too", async () => {
    const source = portals();
    const [mine, theirs] = [await inWorkspace(source, first), await inWorkspace(source, second)];
    const card = await mine.createCard("aurora", { title: "Reel da Aurora" });
    const list = await mine.createList("aurora", "Semana 1");
    await theirs.createCard("sol", { title: "Post da Sol" });

    expect((await mine.cards()).map((c) => c.title)).toEqual(["Reel da Aurora"]);
    expect((await theirs.cards()).map((c) => c.title)).toEqual(["Post da Sol"]);
    expect(await theirs.lists("aurora")).toEqual([]);
    await expect(theirs.updateCard(card.id, { title: "Trocado" })).rejects.toThrow();
    await expect(theirs.renameList(list.id, "Trocada")).rejects.toThrow();
    await theirs.deleteCard(card.id);
    expect((await mine.cards()).map((c) => c.title)).toEqual(["Reel da Aurora"]);
  });

  test("the worker's pass makes each board's tasks in its own workspace", async () => {
    const source = portals();
    expect(await source.inUse()).toEqual([]);
    expect(await portalTasksTick({ db: f.db, pubsub: f.pubsub }, source)).toBeNull();
    await (await inWorkspace(source, first)).createCard("aurora", { title: "Reel da Aurora" });
    await (await inWorkspace(source, second)).createCard("sol", { title: "Post da Sol" });
    expect(await portalTasksTick({ db: f.db, pubsub: f.pubsub }, source)).toMatchObject({ created: 2 });
    expect(await tasksOf(first)).toEqual(["Reel da Aurora"]);
    expect(await tasksOf(second)).toEqual(["Post da Sol"]);
  });

  test("a client's finance stays out of every workspace's narrowed portal", async () => {
    const source = portals();
    const whole = await inWorkspace(source, second);
    const list = await whole.createList("sol", "Cobranças", "finance");
    await whole.createCard("sol", { title: "Fatura", list: list.id });
    const narrowed = await portalOf(f.db, portalsWithoutFinance(source), second);
    expect(await whole.cards()).toHaveLength(1);
    expect(await narrowed?.cards()).toEqual([]);
  });
});

describe("a server with a bridge", () => {
  test("the bridge is one workspace's; the others have their own, never its clients", async () => {
    const bridge = createFakeApprovalPortal();
    await bridge.createCard("acme", { title: "Da ponte" });
    const source = portals(bridge);
    expect(await portalOf(f.db, source, first)).toBe(bridge);
    expect(await portalEmbeddedOf(f.db, source, first)).toBe(false);
    expect(await portalEmbeddedOf(f.db, source, second)).toBe(true);
    expect(await (await inWorkspace(source, second)).cards()).toEqual([]);
  });

  test("it belongs to the workspace that already had its tasks", async () => {
    await f.db.insert(schema.issues).values({
      orgId: second,
      number: 1,
      title: "Reel",
      source: { type: "portal", client: "acme", cardId: "c-1" },
      createdByType: "person",
      createdById: f.owner.id,
    });
    expect(await bridgeWorkspace(f.db)).toBe(second);
  });

  test("it stays there once another workspace makes tasks", async () => {
    const bridge = createFakeApprovalPortal();
    const source = portals(bridge);
    expect(await portalOf(f.db, source, first)).toBe(bridge);
    await (await inWorkspace(source, second)).createCard("sol", { title: "Post da Sol" });
    await portalTasksTick({ db: f.db, pubsub: f.pubsub }, source);
    // A server that just started reads whose it is from what was written down, not worked out again from the tasks.
    const [row] = await f.db.select().from(schema.instancePortalBridge);
    expect(row?.workspaceId).toBe(first);
    expect(await portalOf(f.db, portals(bridge), first)).toBe(bridge);
  });

  test("once its workspace is deleted, the bridge is nobody's: the row still names that one", async () => {
    await f.db.insert(schema.instancePortalBridge).values({ id: 1, workspaceId: crypto.randomUUID() });
    const source = portals(createFakeApprovalPortal());
    for (const orgId of [first, second]) expect(await portalEmbeddedOf(f.db, source, orgId)).toBe(true);
  });

  test("a bridge that doesn't answer never keeps the other workspaces' boards from their tasks", async () => {
    const bridge = createFakeApprovalPortal();
    bridge.cards = async () => {
      throw new Error("bridge is down");
    };
    const source = portals(bridge);
    await (await inWorkspace(source, second)).createCard("sol", { title: "Post da Sol" });
    await expect(portalTasksTick({ db: f.db, pubsub: f.pubsub }, source)).rejects.toThrow("bridge is down");
    expect(await tasksOf(second)).toEqual(["Post da Sol"]);
  });
});
