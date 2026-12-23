import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type ApprovalPortals,
  createFakeApprovalPortal,
  createFakeEmailSender,
  createMemoryBlobStore,
} from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  type ArtifactDeps,
  announcePortalPost,
  bridgeWorkspace,
  createEmbeddedApprovalPortal,
  createOrganization,
  createPortalToolSource,
  createWorkspacePortals,
  creativeStudioPlaybook,
  getOrgSettings,
  issueWorkBrief,
  listMemberships,
  PORTAL_NOTIFY_JOB,
  portalEmbeddedOf,
  portalNamesBlock,
  portalOf,
  portalTasksTick,
  projectManagementOn,
  type ToolContext,
  updateOrgSettings,
  upsertPortalClient,
} from "../src";
import { portalDigest } from "../src/approval-portal-watch";
import { whatsappPortalClients } from "../src/whatsapp/contacts";
import { addMember, type Fixture, SECRET, setup } from "./fixtures";

// Gestão de projetos turned off for one workspace (docs/adr/doug-0228-project-management-switch.md): nothing of it is
// left for agents, passes or clients, nothing is deleted, and turning it on brings everything back as it was.

const PUBLIC_URL = "https://acme.example";
let f: Fixture;
let orgId: string;
let source: ApprovalPortals;

const portals = (bridge: ReturnType<typeof createFakeApprovalPortal> | null = null) =>
  createWorkspacePortals({
    db: f.db,
    bridge,
    own: (id) =>
      createEmbeddedApprovalPortal({
        db: f.db,
        orgId: id,
        blobs: createMemoryBlobStore(),
        publicUrl: PUBLIC_URL,
        secret: SECRET,
      }),
  });

beforeEach(async () => {
  f = await setup();
  orgId = f.org.id;
  source = portals();
});
afterEach(async () => {
  await f?.close();
});

const turn = (on: boolean, id = orgId) => updateOrgSettings(f.db, f.owner.id, id, { projectManagement: on });
const pass = () => portalTasksTick({ db: f.db, pubsub: f.pubsub }, source);
const ctx = () =>
  ({ db: f.db, orgId, agentId: f.agent.id, runId: crypto.randomUUID(), channelId: f.general.id }) as ToolContext;
const toolSource = () => createPortalToolSource({ portal: source, artifacts: f.artifactDeps as ArtifactDeps });

/** Every row the board keeps, but the pass's own clocks. */
async function kept() {
  const of = async (
    table: "portal_clients" | "portal_client_links" | "portal_cards" | "portal_lists" | "portal_posts",
  ) =>
    (
      (await f.db.execute(
        sql`select * from ${sql.identifier(table)} where org_id = ${orgId} order by id`,
      )) as unknown as {
        rows: unknown[];
      }
    ).rows;
  return {
    clients: await of("portal_clients"),
    links: await of("portal_client_links"),
    cards: await of("portal_cards"),
    lists: await of("portal_lists"),
    posts: await of("portal_posts"),
    tasks: await f.db
      .select({
        id: schema.issues.id,
        title: schema.issues.title,
        status: schema.issues.status,
        source: schema.issues.source,
      })
      .from(schema.issues)
      .where(eq(schema.issues.orgId, orgId))
      .orderBy(schema.issues.number),
  };
}

async function withClient() {
  await upsertPortalClient(
    { db: f.db, publicUrl: PUBLIC_URL, secret: SECRET },
    orgId,
    { client: "aurora", name: "Padaria Aurora", contacts: [{ name: "Ana", email: "ana@example.com" }] },
    f.owner.id,
  );
  const portal = await portalOf(f.db, source, orgId);
  if (!portal) throw new Error("no portal");
  const week = await portal.createList("aurora", "SEMANA 23/11 ate 27/11");
  const card = await portal.createCard("aurora", { title: "Reel da Aurora", type: "reel", list: week.id });
  return { portal, card };
}

describe("the switch", () => {
  test("on by default, changed only by who configures, and audited once per change", async () => {
    expect(await projectManagementOn(f.db, orgId)).toBe(true);
    expect((await getOrgSettings(f.db, f.owner.id, orgId)).projectManagement).toBe(true);
    const member = await addMember(f.db, orgId, "membro@example.com");
    await expect(updateOrgSettings(f.db, member.id, orgId, { projectManagement: false })).rejects.toThrow();
    expect(await projectManagementOn(f.db, orgId)).toBe(true);

    expect((await turn(false)).projectManagement).toBe(false);
    await turn(false);
    // Another setting leaves it as it is.
    await updateOrgSettings(f.db, f.owner.id, orgId, { teamWatch: false });
    expect(await projectManagementOn(f.db, orgId)).toBe(false);
    expect((await listMemberships(f.db, f.owner.id))[0]?.projectManagement).toBe(false);
    await turn(true);
    const rows = await f.db
      .select({ details: schema.auditLog.details })
      .from(schema.auditLog)
      .where(
        and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, "organization.project_management_changed")),
      )
      .orderBy(schema.auditLog.seq);
    expect(rows.map((r) => r.details)).toEqual([
      { from: true, to: false },
      { from: false, to: true },
    ] as never);
  });

  test("a new workspace starts as the server says; the ones there already keep theirs", async () => {
    const { organization } = await createOrganization(
      f.db,
      f.owner.id,
      { name: "Escritório", mode: "personal" },
      { projectManagement: false },
    );
    expect(await projectManagementOn(f.db, organization.id)).toBe(false);
    expect((await getOrgSettings(f.db, f.owner.id, organization.id)).mode).toBe("personal");
    expect(await portalOf(f.db, source, organization.id)).toBeNull();
    expect(await projectManagementOn(f.db, orgId)).toBe(true);
    expect(await portalOf(f.db, source, orgId)).not.toBeNull();
  });
});

describe("off, agents have none of it", () => {
  test("no tools, no names, no digest, no clients on WhatsApp; a tool listed before the change is refused", async () => {
    const { card } = await withClient();
    await pass();
    const [task] = await f.db
      .select({ id: schema.issues.id })
      .from(schema.issues)
      .where(sql`${schema.issues.source}->>'cardId' = ${card.id}`);
    const read = async () => ({
      tools: (await toolSource().tools(ctx())).length,
      names: await portalNamesBlock(f.db, orgId),
      digest: await portalDigest(f.db, orgId, "UTC"),
      whatsapp: await whatsappPortalClients({ db: f.db }, orgId),
      brief: (await issueWorkBrief(f.db, orgId, task?.id ?? "")) ?? "",
    });
    const before = await read();
    expect(before.tools).toBeGreaterThan(0);
    expect(before.names).toContain("Gestão");
    expect(before.digest).toContain("Reel da Aurora");
    expect(before.whatsapp).toEqual(["aurora"]);
    expect(before.brief).toContain("portal_card");

    const listed = await toolSource().tools(ctx());
    await turn(false);
    const off = await read();
    expect(off).toMatchObject({ tools: 0, names: "", digest: "", whatsapp: [] });
    // The task stays a task, with nothing of the board to go through.
    expect(off.brief).toContain("Reel da Aurora");
    expect(off.brief).not.toContain("portal_");
    for (const tool of listed) {
      const refused = await tool.execute({ client: "aurora", title: "Outro" }, ctx());
      expect(refused).toMatchObject({ isError: true });
      expect(refused.content).toContain("is off in this workspace");
    }

    await turn(true);
    expect(await read()).toEqual(before);
  });

  test("the studio playbooks drop the board", () => {
    for (const handle of ["chess", "rosa", "sony", "mark"]) {
      expect(creativeStudioPlaybook({ handle })).toContain("Next-step panel (Gestão)");
      const off = creativeStudioPlaybook({ handle }, false);
      expect(off).toContain("No Gestão here");
      expect(off).not.toContain("portal_card");
    }
  });
});

describe("off, nothing runs and nothing is lost", () => {
  test("the pass skips the workspace, and back on it finds every card, task and link as they were", async () => {
    const { portal, card } = await withClient();
    const upload = await portal.upload("reel.mp4", new Uint8Array([1]));
    await portal.send({ client: "aurora", type: "reel", files: [upload], title: "Já no cliente", caption: "Um" });
    await pass();
    await pass();
    const before = await kept();
    expect(before.tasks.length).toBeGreaterThan(0);

    await turn(false);
    expect(await pass()).toBeNull();
    expect(await kept()).toEqual(before);

    await turn(true);
    expect(await pass()).toMatchObject({ created: 0 });
    const after = await kept();
    expect(after.cards.length).toBe(before.cards.length);
    expect(after.tasks.map((t) => [t.id, t.title, t.status])).toEqual(
      before.tasks.map((t) => [t.id, t.title, t.status]),
    );
    expect({ clients: after.clients, links: after.links, lists: after.lists, posts: after.posts }).toEqual({
      clients: before.clients,
      links: before.links,
      lists: before.lists,
      posts: before.posts,
    });
    expect((await (await portalOf(f.db, source, orgId))?.cards("aurora"))?.some((c) => c.id === card.id)).toBe(true);
  });

  test("a client is told nothing while it is off, and once of what waited when it is on", async () => {
    const { portal } = await withClient();
    const upload = await portal.upload("reel.mp4", new Uint8Array([1]));
    const job = await portal.send({ client: "aurora", type: "reel", files: [upload], caption: "Um" });
    await f.db.update(schema.outbox).set({ status: "done" }).where(eq(schema.outbox.kind, PORTAL_NOTIFY_JOB));
    const email = createFakeEmailSender();
    const announce = () =>
      announcePortalPost({ db: f.db, publicUrl: PUBLIC_URL, secret: SECRET, email }, orgId, job.item as string, 1);

    await turn(false);
    expect(await announce()).toEqual({ sent: 0, skipped: "off" });
    await turn(true);
    const queued = await f.db
      .select({ payload: schema.outbox.payload })
      .from(schema.outbox)
      .where(and(eq(schema.outbox.kind, PORTAL_NOTIFY_JOB), eq(schema.outbox.status, "pending")));
    expect(queued.map((q) => q.payload)).toMatchObject([{ postId: job.item, resumed: true }]);
    expect((await announce()).skipped).not.toBe("off");
  });

  test("one workspace's switch is its own, and the bridge's stays the bridge's", async () => {
    const other = (await createOrganization(f.db, f.owner.id, { name: "Escritório" })).organization.id;
    const bridge = createFakeApprovalPortal();
    await bridge.createCard("acme", { title: "Post da ponte" });
    source = portals(bridge);
    expect(await bridgeWorkspace(f.db)).toBe(orgId);
    await pass();

    await turn(false);
    expect(await portalOf(f.db, source, orgId)).toBeNull();
    expect(await pass()).toBeNull();
    expect(await bridgeWorkspace(f.db)).toBe(orgId);
    // The other workspace never inherits it: it keeps its own portal.
    expect(await portalEmbeddedOf(f.db, source, other)).toBe(true);
    expect(await (await portalOf(f.db, source, other))?.cards()).toEqual([]);

    await turn(true);
    expect(await portalOf(f.db, source, orgId)).toBe(bridge);
    expect(await pass()).toMatchObject({ created: 0 });
    expect((await bridge.cards()).map((c) => c.title)).toEqual(["Post da ponte"]);
  });
});
