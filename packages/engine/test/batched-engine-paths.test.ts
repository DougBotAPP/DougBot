import { afterEach, describe, expect, test } from "bun:test";
import {
  type ApprovalPortal,
  createFakeApprovalPortal,
  createMemoryBlobStore,
  type PortalItem,
  userTopic,
} from "@dougbot/adapters";
import { and, countQueries, eq, inArray, schema } from "@dougbot/db";
import {
  addChannelMember,
  checkLinksAsRecipient,
  createAgent,
  createArtifact,
  createChannel,
  createFileArtifact,
  createIssue,
  createOrganization,
  createRole,
  enqueueWaitingResets,
  openDm,
  openTaskConversation,
  proposeChange,
  REQUEST_PERMISSION_TOOL,
  requestReset,
  resetWorkspace,
  setMemberRoles,
  setPortalCardFiles,
} from "../src";
import { editableDrafts } from "../src/approval-drafts";
import { planTool, portalPlan, schedulePlace } from "../src/approval-portal-plan";
import { withoutFinance } from "../src/approval-portal-private";
import { APPROVALS_DIGEST_JOB, digestWaitingOn, queueApprovalsDigest } from "../src/approvals-digest";
import { createMcpEventStream, openMcpSession } from "../src/apps/mcp-sessions";
import { clearCaches } from "../src/cache";
import { createComposioSlidesToolSource, forgetSlideReadings } from "../src/connectors/composio-slides";
import { forgetSharedSlides, googleSlideRequests } from "../src/connectors/google-slides-requests";
import {
  planSlides,
  type RawPresentation,
  readPresentation,
  standing,
  stillThere,
  withAfter,
  withNames,
} from "../src/connectors/native/google/slides-plan";
import { delegateDougCentralDecisions, dispatchDougCentralMessage } from "../src/doug-central-act";
import { deleteIssue } from "../src/issue-deletion";
import { createBoard } from "../src/kanban";
import { boardsInMeeting } from "../src/meeting-scope";
import { moveInQueue } from "../src/task-queue";
import { listVault } from "../src/vault/items";
import { holdForVaultSecret, usableVaultSecretsOf } from "../src/vault/secret-guard";
import { agentView, hasValue, loadVault, loadVaultMeta } from "../src/vault/views";
import { addMember, addUser, type Fixture, setup } from "./fixtures";
import { box, composioSlidesMock, connectSlides, DECK_ID, DECK_LINK } from "./google-slides-fixtures";
import { runContext } from "./mail-fixtures";

let currentFixture: Fixture | undefined;
async function openFixture() {
  const fx = await setup();
  currentFixture = fx;
  return fx;
}

afterEach(async () => {
  setPortalCardFiles(null);
  forgetSlideReadings();
  forgetSharedSlides();
  const current = currentFixture;
  currentFixture = undefined;
  await current?.close();
});

const PUBLIC = "https://app.example.test";

describe("batched engine paths: semantic equivalence and bounded query counts", () => {
  test("link-check: evaluates Drive links in one batch with team-work fallback and bounded SQL", async () => {
    const fx = await openFixture();
    const members = [];
    for (let i = 0; i < 12; i++) members.push(await addMember(fx.db, fx.org.id, "member", `m${i}`));
    const room = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "check-room", visibility: "private" });
    for (const m of members) await addChannelMember(fx.db, fx.owner.id, fx.org.id, room.id, { userId: m.id });
    const secret = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "secret-only", visibility: "private" });

    const owner = { type: "person" as const, userId: fx.owner.id };
    const doc = { kind: "document" as const, markdown: "# Note" };
    const openFile = await createArtifact(fx.artifactDeps, owner, fx.org.id, {
      title: "Open",
      channelId: room.id,
      content: doc,
    });
    const partialFile = await createArtifact(fx.artifactDeps, owner, fx.org.id, {
      title: "Partial",
      channelId: secret.id,
      content: doc,
    });
    await fx.db
      .update(schema.artifacts)
      .set({ share: "people", shareUserIds: members.slice(0, 4).map((m) => m.id) })
      .where(eq(schema.artifacts.id, partialFile.id));
    const teamWorkFile = await createArtifact(fx.artifactDeps, owner, fx.org.id, {
      title: "PortalAttachment",
      channelId: secret.id,
      content: doc,
    });
    const deletedFile = await createArtifact(fx.artifactDeps, owner, fx.org.id, {
      title: "Gone",
      channelId: room.id,
      content: doc,
    });
    await fx.db.update(schema.artifacts).set({ deletedAt: new Date() }).where(eq(schema.artifacts.id, deletedFile.id));
    // Expose `teamWorkFile` via the bridge portal card hook: every org member should be able to open it.
    setPortalCardFiles(async (_db, orgId) => new Set(orgId === fx.org.id ? [teamWorkFile.id] : []));

    const link = (id: string) => `${PUBLIC}/org/${fx.org.id}/drive/${id}`;
    const otherOrgUrl = `${PUBLIC}/org/${crypto.randomUUID()}/drive/${openFile.id}`;

    clearCaches();
    const { result, queries } = await countQueries(() =>
      checkLinksAsRecipient(
        {
          db: fx.db,
          publicUrl: PUBLIC,
          fetch: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
        },
        {
          orgId: fx.org.id,
          userId: fx.owner.id,
          channelId: room.id,
          urls: [link(openFile.id), link(partialFile.id), link(teamWorkFile.id), link(deletedFile.id), otherOrgUrl],
        },
      ),
    );

    expect(result).toEqual([
      { url: link(openFile.id), verdict: "open" },
      { url: link(partialFile.id), verdict: "asks_access", blocked: 8 },
      { url: link(teamWorkFile.id), verdict: "open" },
      { url: link(deletedFile.id), verdict: "unchecked" },
      { url: otherOrgUrl, verdict: "unchecked" },
    ]);
    // Must stay bounded regardless of channel member count (13 users x 4 files would be >150 queries unbatched).
    expect(queries).toBeLessThan(25);
  });

  test("approval-drafts: preloads mail policies with DEFAULT_MAIL_POLICY fallback and projected columns", async () => {
    const fx = await openFixture();
    const [accWithPolicy, accDefault] = await fx.db
      .insert(schema.mailAccounts)
      .values([
        {
          orgId: fx.org.id,
          provider: "imap",
          via: "imap",
          address: "sales@example.com",
          aliases: ["hello@example.com"],
          label: "Sales",
          status: "active",
          createdByUserId: fx.owner.id,
          secretCiphertext: "X".repeat(2048),
        },
        {
          orgId: fx.org.id,
          provider: "imap",
          via: "imap",
          address: "support@example.com",
          aliases: ["help@example.com"],
          label: "Support",
          status: "active",
          createdByUserId: fx.owner.id,
          secretCiphertext: "Y".repeat(2048),
        },
      ])
      .returning();
    if (!accWithPolicy || !accDefault) throw new Error("missing mail accounts");

    await fx.db.insert(schema.mailAgentPolicies).values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      accountId: accWithPolicy.id,
      fromAddress: "sales@example.com",
      allowedRecipients: ["@acme.com"],
    });

    const rows = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: crypto.randomUUID(),
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: crypto.randomUUID(),
        missionId: null,
        connectionId: accWithPolicy.id,
        status: "pending" as const,
        tool: "mail_sales_send",
        title: `Send ${i}`,
        detail: "to=a@acme.com",
        params: { to: ["a@acme.com"], subject: `Pinned ${i}`, body: `Body ${i}` },
      })),
      // No explicit mailAgentPolicies row -> must still get editable draft using DEFAULT_MAIL_POLICY.
      {
        id: crypto.randomUUID(),
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: crypto.randomUUID(),
        missionId: null,
        connectionId: accDefault.id,
        status: "pending" as const,
        tool: "mail_support_send",
        title: "Support send",
        detail: "to=b@acme.com",
        params: { to: ["b@acme.com"], subject: "Default policy", body: "Hello" },
      },
      {
        id: crypto.randomUUID(),
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: crypto.randomUUID(),
        missionId: null,
        connectionId: null,
        status: "pending" as const,
        tool: "whatsapp_send",
        title: "WhatsApp",
        detail: "",
        params: { text: "Oi cliente" },
      },
    ];

    const { result, queries } = await countQueries(() => editableDrafts(fx.db, rows as never));
    expect(result.size).toBe(12);
    const firstRow = rows[0];
    const defaultRow = rows[10];
    const whatsappRow = rows[11];
    if (!firstRow || !defaultRow || !whatsappRow) throw new Error("missing rows");
    // Pinned policy leaves only one from option -> `from: null`.
    expect(result.get(firstRow.id)?.from).toBeNull();
    // Default policy exposes both address + alias -> editable `from`.
    expect(result.get(defaultRow.id)?.from).toEqual({
      value: "support@example.com",
      options: ["support@example.com", "help@example.com"],
    });
    expect(result.get(whatsappRow.id)?.body.value).toBe("Oi cliente");
    expect(queries).toBeLessThanOrEqual(4);
  });

  test("vault: loadVaultMeta matches loadVault semantics without fetching secret blobs", async () => {
    const fx = await openFixture();
    const [conn] = await fx.db
      .insert(schema.vaultConnections)
      .values({
        orgId: fx.org.id,
        kind: "onepassword",
        label: "Team 1P",
        secretCiphertext: "CONN_SECRET",
        wrappedDataKey: "WDK",
        kekId: "k1",
        audienceEveryone: true,
        allAgents: true,
      })
      .returning();
    if (!conn) throw new Error("no vault connection");

    await fx.db.insert(schema.vaultItems).values([
      {
        orgId: fx.org.id,
        kind: "key",
        title: "Stripe",
        keyName: "STRIPE_API_KEY",
        keyHint: "9999",
        secretCiphertext: "S".repeat(4096),
        wrappedDataKey: "W",
        kekId: "k1",
        secretVersion: 3,
        previousSecrets: [
          { secretCiphertext: "P1", wrappedDataKey: "W", kekId: "k1", secretVersion: 1 },
          { secretCiphertext: "P2", wrappedDataKey: "W", kekId: "k1", secretVersion: 2 },
        ],
        audienceEveryone: true,
        allAgents: true,
      },
      {
        orgId: fx.org.id,
        kind: "login",
        title: "Empty login",
        website: "https://empty.example.com",
        match: "exact",
        username: "admin",
        secretCiphertext: null,
        audienceEveryone: true,
        allAgents: true,
      },
      {
        orgId: fx.org.id,
        kind: "login",
        connectionId: conn.id,
        externalRef: "ext-1",
        title: "External login",
        website: "https://portal.example.com",
        match: "exact",
        username: "ops",
        accessFromConnection: true,
        audienceEveryone: false,
        allAgents: false,
      },
    ]);

    const full = await loadVault(fx.db, fx.org.id);
    const meta = await loadVaultMeta(fx.db, fx.org.id);
    expect(meta.items.map((i) => i.id)).toEqual(full.items.map((i) => i.id));
    for (let i = 0; i < full.items.length; i++) {
      const fullItem = full.items[i];
      const metaItem = meta.items[i];
      if (!fullItem || !metaItem) throw new Error("missing item");
      expect(hasValue(metaItem)).toBe(hasValue(fullItem));
      expect(agentView(metaItem, null)).toEqual(agentView(fullItem, null));
      expect("secretCiphertext" in metaItem).toBe(false);
      expect("previousSecrets" in metaItem).toBe(false);
    }

    const overview = await listVault(
      { db: fx.db, keyWrapper: fx.keyWrapper, keyWrappers: [fx.keyWrapper], sources: {} },
      fx.owner.id,
      fx.org.id,
    );
    expect(overview.items.map((i) => [i.title, i.hasSecret])).toEqual([
      ["Stripe", true],
      ["Empty login", false],
      ["External login", true],
    ]);

    const run = { orgId: fx.org.id, agentId: fx.agent.id, runId: crypto.randomUUID() };
    const [runRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        id: run.runId,
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!runRow) throw new Error("no run");

    const usable = await usableVaultSecretsOf(fx.db, run);
    expect(usable.keys.map((k) => k.keyName)).toEqual(["STRIPE_API_KEY"]);
    expect(usable.logins.map((l) => l.siteLabel)).toEqual(["portal.example.com"]);

    const holdKey = await holdForVaultSecret(
      fx.db,
      { db: fx.db, orgId: fx.org.id, agentId: fx.agent.id, runId: run.runId, channelId: fx.general.id } as never,
      { name: "STRIPE_API_KEY", purpose: "billing", origin: null, codeDigits: null },
    );
    expect(holdKey?.code).toBe("vault.secret_already_saved");

    const holdLogin = await holdForVaultSecret(
      fx.db,
      { db: fx.db, orgId: fx.org.id, agentId: fx.agent.id, runId: run.runId, channelId: fx.general.id } as never,
      {
        name: "PORTAL_PASS",
        purpose: "sign in",
        origin: "https://portal.example.com",
        username: "ops",
        codeDigits: null,
      },
    );
    expect(holdLogin?.code).toBe("vault.secret_already_saved");
  });

  test("meeting-scope: boardsInMeeting batches board + role checks and enforces sponsor membership", async () => {
    const fx = await openFixture();
    const ana = await addMember(fx.db, fx.org.id, "member", "Ana");
    const bruno = await addMember(fx.db, fx.org.id, "member", "Bruno");
    const role = await createRole(fx.db, fx.owner.id, fx.org.id, { name: "Design", permissions: ["post"] });
    await setMemberRoles(fx.db, fx.owner.id, fx.org.id, ana.id, [role.id]);

    const room = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "call-room", visibility: "private" });
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, room.id, { userId: ana.id });

    const ownerActor = { type: "person" as const, userId: fx.owner.id };
    const everyoneBoard = await createBoard({ db: fx.db }, ownerActor, fx.org.id, {
      name: "Everyone",
      audience: { mode: "everyone" },
    });
    const roleBoard = await createBoard({ db: fx.db }, ownerActor, fx.org.id, {
      name: "Role",
      audience: { mode: "people", roleIds: [role.id] },
    });
    const ownerOnlyBoard = await createBoard({ db: fx.db }, ownerActor, fx.org.id, {
      name: "Private",
      audience: { mode: "owner" },
    });
    const otherBoard = await createBoard({ db: fx.db }, ownerActor, fx.org.id, {
      name: "BrunoOnly",
      audience: { mode: "people", userIds: [bruno.id] },
    });

    const scope = { sessionId: crypto.randomUUID(), channelId: room.id, sponsorId: fx.owner.id };
    const { result, queries } = await countQueries(() =>
      boardsInMeeting(fx.db, fx.org.id, scope, [
        everyoneBoard.id,
        roleBoard.id,
        ownerOnlyBoard.id,
        otherBoard.id,
        "not-a-uuid",
      ]),
    );
    expect([...result].sort()).toEqual([everyoneBoard.id, roleBoard.id].sort());
    expect(queries).toBeLessThanOrEqual(3);

    // Sponsor who is not an org member must see no boards at all.
    const outsider = await addUser(fx.db, "outsider");
    const empty = await boardsInMeeting(
      fx.db,
      fx.org.id,
      { sessionId: crypto.randomUUID(), channelId: room.id, sponsorId: outsider.id },
      [everyoneBoard.id, roleBoard.id],
    );
    expect([...empty]).toEqual([]);
  });

  test("approval-portal-plan & private: preloads labels/members once, preserves card order, hints financeList", async () => {
    const fx = await openFixture();
    const ana = await addMember(fx.db, fx.org.id, "member", "Ana Silva");
    const basePortal = createFakeApprovalPortal();
    let labelCalls = 0;
    const origLabels = basePortal.labels.bind(basePortal);
    basePortal.labels = async () => {
      labelCalls++;
      return origLabels();
    };
    const lbl = await basePortal.createLabel("Urgente", "red");
    expect(lbl.name).toBe("Urgente");

    const tool = planTool(basePortal);
    const ctx = await runContext(fx);
    const out = await tool.execute(
      {
        client: "acme",
        lists: [
          {
            name: "Semana 1",
            posts: Array.from({ length: 6 }, (_, i) => ({
              title: `Post ${i + 1}`,
              labels: ["Urgente"],
              members: ["Ana Silva"],
            })),
          },
          {
            name: "Semana 2",
            posts: [{ title: "Post 7", labels: ["Urgente"], members: [fx.agent.name] }],
          },
        ],
      },
      ctx,
    );
    expect(out.isError).toBeFalsy();
    expect(labelCalls).toBe(1);

    const plan = await portalPlan(basePortal, "acme");
    expect(plan.lists.find((l) => l.name === "Semana 1")?.cards.map((c) => c.title)).toEqual([
      "Post 1",
      "Post 2",
      "Post 3",
      "Post 4",
      "Post 5",
      "Post 6",
    ]);
    expect(plan.lists.find((l) => l.name === "Semana 1")?.cards[0]?.members).toEqual([ana.id]);

    const firstListId = plan.lists[0]?.id ?? null;
    // schedulePlace ordering matches sorted order for 300 cards in one list.
    const bulkCards = Array.from({ length: 300 }, (_, i) => ({
      id: `c_${i}`,
      client: "acme",
      list: firstListId,
      order: 300 - i,
      createdAt: i,
    }));
    const place = await schedulePlace(basePortal, bulkCards);
    const firstBulk = bulkCards[0];
    const lastBulk = bulkCards[299];
    if (!firstBulk || !lastBulk) throw new Error("missing bulk cards");
    expect(place(lastBulk)).toBeLessThan(place(firstBulk));

    // withoutFinance: non-empty list resolves via hinted client in 1 lists() call; empty finance list still blocked.
    const listCallsByClient: string[] = [];
    const manyClients = Array.from({ length: 20 }, (_, i) => `client_${i}`);
    const hintedClient = manyClients[18] ?? "";
    const emptyFinanceClient = manyClients[19] ?? "";
    const mockPortal: ApprovalPortal = {
      ...basePortal,
      cards: async () =>
        manyClients.slice(0, 19).map((c) => ({
          id: `card_${c}`,
          client: c,
          title: c,
          type: "image",
          state: "todo",
          caption: "",
          date: null,
          editor: null,
          owner: null,
          note: "",
          files: [],
          produceOn: null,
          list: `list_${c}`,
          order: 0,
          description: "",
          labels: [],
          members: [],
          checklist: [],
          comments: [],
          item: null,
          task: null,
          done: false,
          material: false,
          finance: false,
          createdAt: 0,
          updatedAt: 0,
        })),
      items: async () => [],
      clientLooks: async () => ({ colors: { [emptyFinanceClient]: "blue" }, logos: {} }),
      lists: async (client) => {
        listCallsByClient.push(client);
        return [
          {
            id: `list_${client}`,
            name: client,
            kind: client === emptyFinanceClient ? "finance" : "plan",
            week: null,
          },
        ];
      },
      renameList: async (id, name) => ({ id, name, kind: "plan", week: null }),
    };
    const wrapped = withoutFinance(mockPortal);
    await wrapped.renameList(`list_${hintedClient}`, "Renamed");
    expect(listCallsByClient).toEqual([hintedClient]);

    listCallsByClient.length = 0;
    await expect(wrapped.renameList(`list_${emptyFinanceClient}`, "Forbidden")).rejects.toThrow("list not found");
  });

  test("workspace-reset: batches eraseMessages, memoizes blob stores, and bulk-enqueues waiting resets", async () => {
    const fx = await openFixture();
    const extraChannels: { id: string }[] = [];
    for (let i = 0; i < 8; i++) {
      extraChannels.push(await createChannel(fx.db, fx.owner.id, fx.org.id, { name: `reset-ch-${i}` }));
    }
    await fx.db.insert(schema.messages).values(
      Array.from({ length: 10 }, (_, i) => ({
        orgId: fx.org.id,
        channelId: (extraChannels[i % 3] ?? fx.general).id,
        authorType: "person" as const,
        authorUserId: fx.owner.id,
        body: `hello ${i}`,
      })),
    );
    const tiny = new Uint8Array([1, 2, 3, 4]);
    for (let i = 0; i < 6; i++) {
      await createFileArtifact(fx.artifactDeps, { type: "person", userId: fx.owner.id }, fx.org.id, {
        title: `File ${i}`,
        name: `f${i}.bin`,
        bytes: tiny,
        contentType: "application/octet-stream",
        channelId: fx.general.id,
      });
    }
    let forConfigCalls = 0;
    const deletedKeys: string[] = [];
    const blobResolver = {
      forConfig: async (_orgId: string, _configId: string | null) => {
        forConfigCalls++;
        return {
          ...createMemoryBlobStore(),
          delete: async (key: string) => {
            deletedKeys.push(key);
          },
        };
      },
    };
    await requestReset(fx.db, fx.owner.id, fx.org.id);
    const didReset = await resetWorkspace(
      { db: fx.db, pubsub: fx.pubsub, artifacts: fx.artifactDeps, blobs: blobResolver as never },
      fx.org.id,
      { messageBatch: 4 },
    );
    expect(didReset).toBe(true);
    expect(forConfigCalls).toBe(1);
    expect(deletedKeys.length).toBeGreaterThanOrEqual(6);

    // enqueueWaitingResets: multi-row insert + idempotent dedupeKey across 3 waiting orgs.
    const oldTime = new Date(Date.now() - 20 * 60_000);
    const waitingOrgs: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { organization } = await createOrganization(fx.db, fx.owner.id, { name: `Wait ${i}` });
      await fx.db
        .update(schema.organizations)
        .set({ resetRequestedAt: oldTime, resetRequestedBy: fx.owner.id })
        .where(eq(schema.organizations.id, organization.id));
      waitingOrgs.push(organization.id);
    }
    const now = new Date();
    const { result: queued, queries } = await countQueries(() => enqueueWaitingResets(fx.db, now));
    expect(queued).toBe(3);
    expect(queries).toBe(2);
    // Calling again in the same hour is a no-op via dedupeKey conflict.
    await enqueueWaitingResets(fx.db, now);
    const outboxRows = await fx.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "org.reset"));
    const matching = outboxRows.filter((r) => waitingOrgs.includes((r.payload as { orgId?: string }).orgId ?? ""));
    expect(matching).toHaveLength(3);
  });

  test("apps/mcp-sessions: follow matches requireChannelAccess semantics across channel kinds in 1 batch query", async () => {
    const fx = await openFixture();
    const member = await addMember(fx.db, fx.org.id, "member", "Member");
    const pubJoined = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "pub-joined", visibility: "public" });
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, pubJoined.id, { userId: member.id });
    const pubUnjoined = await createChannel(fx.db, fx.owner.id, fx.org.id, {
      name: "pub-unjoined",
      visibility: "public",
    });
    const archived = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "old-ch", visibility: "public" });
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, archived.id, { userId: member.id });
    await fx.db.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, archived.id));
    const ownerDm = await openDm(fx.db, fx.owner.id, fx.org.id, { agentId: fx.agent.id });
    const memberTask = await createIssue({ db: fx.db }, { type: "person", userId: member.id }, fx.org.id, {
      title: "Open task",
    });
    const taskConv = await openTaskConversation(fx.db, { type: "person", userId: member.id }, fx.org.id, memberTask.id);

    const [grant] = await fx.db
      .insert(schema.appGrants)
      .values({
        orgId: fx.org.id,
        userId: member.id,
        kind: "token",
        displayKind: "token",
        displayName: "Test",
        scopes: ["read"],
      })
      .returning();
    if (!grant) throw new Error("no grant");

    const principal = {
      orgId: fx.org.id,
      orgName: fx.org.name,
      userId: member.id,
      personName: "Member",
      grantId: grant.id,
      scopes: ["read" as const],
      app: { name: "Test", brand: null, host: null, kind: "token" },
      refusal: null,
    };
    const session = await openMcpSession(fx.db, principal);
    session.subscribedUris = [
      `dougbot://channels/${pubJoined.id}`,
      `dougbot://channels/${pubUnjoined.id}`, // unjoined public -> denied for non-admin
      `dougbot://channels/${archived.id}`, // archived -> denied
      `dougbot://channels/${ownerDm.id}`, // someone else's DM -> denied
      `dougbot://channels/${taskConv.channelId}`, // task conversation -> allowed
      "dougbot://channels/------------------------------------", // malformed 36-char -> ignored safely
    ];

    const subscribedTopics = new Set<string>();
    const trackedPubsub = {
      ...fx.pubsub,
      subscribe: (topic: string, handler: Parameters<typeof fx.pubsub.subscribe>[1]) => {
        subscribedTopics.add(topic);
        return fx.pubsub.subscribe(topic, handler);
      },
    };
    const ac = new AbortController();
    clearCaches();
    const { result: stream, queries } = await countQueries(() =>
      createMcpEventStream({ db: fx.db, pubsub: trackedPubsub, publicUrl: PUBLIC }, principal, session, ac.signal),
    );
    ac.abort();
    await stream.cancel();

    expect(subscribedTopics.has(`channel:${pubJoined.id}`)).toBe(true);
    expect(subscribedTopics.has(`channel:${taskConv.channelId}`)).toBe(true);
    expect(subscribedTopics.has(`channel:${pubUnjoined.id}`)).toBe(false);
    expect(subscribedTopics.has(`channel:${archived.id}`)).toBe(false);
    expect(subscribedTopics.has(`channel:${ownerDm.id}`)).toBe(false);
    expect(queries).toBeLessThanOrEqual(4);
  });

  test("task-queue: bulk renumbers null and too-close positions in one UPDATE and notifies all admins", async () => {
    const fx = await openFixture();
    const admin2 = await addMember(fx.db, fx.org.id, "admin", "Admin2");
    const assignee = { type: "person" as const, id: fx.owner.id };
    const issues = [];
    for (let i = 0; i < 15; i++) {
      issues.push(
        await createIssue({ db: fx.db }, { type: "person", userId: fx.owner.id }, fx.org.id, {
          title: `Q${i}`,
          assignees: [assignee],
        }),
      );
    }
    await fx.db
      .update(schema.issueAssignees)
      .set({ queuePosition: null })
      .where(and(eq(schema.issueAssignees.orgId, fx.org.id), eq(schema.issueAssignees.assigneeId, fx.owner.id)));

    const firstIssue = issues[0];
    const lastIssue = issues[14];
    if (!firstIssue || !lastIssue) throw new Error("missing issues");

    const heard: string[] = [];
    const off1 = fx.pubsub.subscribe(userTopic(fx.org.id, fx.owner.id), () => heard.push(fx.owner.id));
    const off2 = fx.pubsub.subscribe(userTopic(fx.org.id, admin2.id), () => heard.push(admin2.id));
    try {
      const { result: order, queries } = await countQueries(() =>
        moveInQueue({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, assignee, {
          taskId: lastIssue.id,
          afterId: firstIssue.id,
        }),
      );
      expect(order[0]).toBe(firstIssue.id);
      expect(order[1]).toBe(lastIssue.id);
      expect(order).toHaveLength(15);
      // Bulk renumber avoids 15 per-row updates.
      expect(queries).toBeLessThanOrEqual(10);
      expect(heard.sort()).toEqual([admin2.id, fx.owner.id].sort());
    } finally {
      off1();
      off2();
    }
  });

  test("approvals-digest: multi-row queueApprovalsDigest and browser-profile permission fidelity in digestWaitingOn", async () => {
    const fx = await openFixture();
    const now = new Date("2026-11-06T01:02:00Z");
    const userIds = Array.from({ length: 12 }, (_, i) => `u_dig_${i}`);
    const dup = userIds[0] ?? "u_dig_0";
    const { queries } = await countQueries(() => queueApprovalsDigest(fx.db, fx.org.id, [...userIds, dup], now));
    expect(queries).toBe(1);
    const queued = await fx.db.select().from(schema.outbox).where(eq(schema.outbox.kind, APPROVALS_DIGEST_JOB));
    expect(queued).toHaveLength(12);
    expect(queued[0]?.nextAttemptAt.toISOString()).toBe("2026-11-06T01:20:00.000Z");
    expect(queued[0]?.maxAttempts).toBe(4);

    // Role with manage_agents ONLY (without manage_connectors): must receive normal permission request, NOT browser-profile request!
    const agentMgrRole = await createRole(fx.db, fx.owner.id, fx.org.id, {
      name: "AgentMgr",
      permissions: ["manage_agents"],
    });
    const mgr = await addMember(fx.db, fx.org.id, "member", "Mgr");
    await setMemberRoles(fx.db, fx.owner.id, fx.org.id, mgr.id, [agentMgrRole.id]);
    const exp = new Date(now.getTime() + 3600_000);
    const [normalPerm, browserPerm] = await fx.db
      .insert(schema.approvals)
      .values([
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: crypto.randomUUID(),
          toolUseId: "tu_perm_1",
          tool: REQUEST_PERMISSION_TOOL,
          scope: "permissions:manage",
          title: "Grant tool",
          detail: "",
          params: { permission: "connector:github", extra: "X".repeat(4096) },
          actionHash: "h_perm_1",
          status: "pending",
          ownerUserId: fx.owner.id,
          expiresAt: exp,
        },
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: crypto.randomUUID(),
          toolUseId: "tu_perm_2",
          tool: REQUEST_PERMISSION_TOOL,
          scope: "permissions:manage",
          title: "Grant browser profile",
          detail: "",
          params: { permission: "browser-profile:prof-1", extra: "Y".repeat(4096) },
          actionHash: "h_perm_2",
          status: "pending",
          ownerUserId: fx.owner.id,
          expiresAt: exp,
        },
      ])
      .returning();
    if (!normalPerm || !browserPerm) throw new Error("missing approvals");

    const waitingForMgr = await digestWaitingOn(fx.db, fx.org.id, mgr.id, now);
    expect(waitingForMgr).toEqual([normalPerm.id]);
    const waitingForOwner = await digestWaitingOn(fx.db, fx.org.id, fx.owner.id, now);
    expect(waitingForOwner).toEqual([normalPerm.id, browserPerm.id]);
  });

  test("issue-deletion: bulk-deletes visible subtask tree, conversations, and enqueues outbox jobs in 1 batch", async () => {
    const fx = await openFixture();
    const member = await addMember(fx.db, fx.org.id, "member", "Member");
    const root = await createIssue({ db: fx.db }, { type: "person", userId: member.id }, fx.org.id, { title: "Root" });
    const convIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const sub = await createIssue({ db: fx.db }, { type: "person", userId: member.id }, fx.org.id, {
        title: `Sub ${i}`,
        parentIssueId: root.id,
      });
      const conv = await openTaskConversation(fx.db, { type: "person", userId: member.id }, fx.org.id, sub.id);
      convIds.push(conv.channelId);
    }
    // Hidden restricted subtask: must survive with parentIssueId = null.
    const hiddenSub = await createIssue({ db: fx.db }, { type: "person", userId: fx.owner.id }, fx.org.id, {
      title: "Secret Sub",
      parentIssueId: root.id,
      audience: { mode: "people", userIds: [fx.owner.id] },
    });

    await deleteIssue({ db: fx.db, pubsub: fx.pubsub } as never, member.id, fx.org.id, root.id);

    const remaining = await fx.db.select().from(schema.issues).where(eq(schema.issues.orgId, fx.org.id));
    expect(remaining.map((r) => [r.id, r.parentIssueId])).toEqual([[hiddenSub.id, null]]);

    const chRows = await fx.db.select().from(schema.channels).where(inArray(schema.channels.id, convIds));
    expect(chRows).toHaveLength(6);
    for (const ch of chRows) {
      expect(ch.deletedAt).not.toBeNull();
      expect(ch.archivedAt).not.toBeNull();
      expect(ch.name).toBe(`deleted-${ch.id}`);
    }
    const jobs = await fx.db.select().from(schema.outbox).where(eq(schema.outbox.orgId, fx.org.id));
    expect(jobs.filter((j) => j.kind === "channel.delete")).toHaveLength(6);
    expect(
      jobs.filter((j) => j.kind === "search.index" && (j.payload as { kind?: string }).kind === "issue").length,
    ).toBeGreaterThanOrEqual(7);
  });

  test("doug-central-act: batches approvals/proposals/portal per org and preserves order across orgs", async () => {
    const fx = await openFixture();
    const { organization: org2, general: gen2 } = await createOrganization(fx.db, fx.owner.id, { name: "Org Two" });
    const ag2 = await createAgent(
      fx.db,
      fx.owner.id,
      org2.id,
      { name: "HelperTwo", handle: "helpertwo", role: "Helper", instructions: "Help" },
      { model: "auto" },
    );
    const missingOrgId = crypto.randomUUID();
    const dispatched = await dispatchDougCentralMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, {
      orgIds: [fx.org.id, missingOrgId, org2.id],
      body: "Status report",
    });
    expect(dispatched.map((r) => [r.orgId, r.ok])).toEqual([
      [fx.org.id, true],
      [missingOrgId, false],
      [org2.id, true],
    ]);

    const exp = new Date(Date.now() + 3600_000);
    const [ap1, ap2] = await fx.db
      .insert(schema.approvals)
      .values([
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: crypto.randomUUID(),
          toolUseId: "dc_tu_1",
          tool: "send_webhook",
          scope: "webhooks:write",
          title: "Webhook A",
          detail: "",
          params: {},
          actionHash: "dc_h_1",
          ownerUserId: fx.owner.id,
          expiresAt: exp,
        },
        {
          orgId: org2.id,
          agentId: ag2.id,
          channelId: gen2.id,
          threadRootId: crypto.randomUUID(),
          toolUseId: "dc_tu_2",
          tool: "send_webhook",
          scope: "webhooks:write",
          title: "Webhook B",
          detail: "",
          params: {},
          actionHash: "dc_h_2",
          ownerUserId: fx.owner.id,
          expiresAt: exp,
        },
      ])
      .returning();
    if (!ap1 || !ap2) throw new Error("missing approvals");

    const made = await proposeChange(
      { db: fx.db, pubsub: fx.pubsub },
      {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        target: "agent_instructions",
        change: "Be concise.",
        rationale: "Shorter replies",
        requesterId: fx.owner.id,
      },
    );
    const proposal = made.proposals[0];
    if (!proposal) throw new Error("missing proposal");

    const fakePortal = createFakeApprovalPortal({
      items: [
        {
          client: "Cafe",
          id: "p1",
          title: "Post Capa",
          type: "image",
          status: "adjust_requested",
          scheduledFor: null,
          publishedAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          editor: null,
          caption: "",
          files: 1,
          video: false,
          version: 1,
          missing: [],
          released: false,
          lastNote: null,
          postUrl: null,
          link: "https://portal.test/p1",
        } satisfies PortalItem,
      ],
    });

    const delegated = await delegateDougCentralDecisions(
      { db: fx.db, pubsub: fx.pubsub, portal: fakePortal },
      fx.owner.id,
      {
        items: [
          { orgId: fx.org.id, kind: "approval", targetId: ap1.id },
          { orgId: fx.org.id, kind: "proposal", targetId: proposal.id },
          { orgId: fx.org.id, kind: "portal", targetId: "Cafe/p1" },
          { orgId: org2.id, kind: "approval", targetId: ap2.id },
        ],
      },
    );
    expect(delegated.map((r) => [r.orgId, r.ok])).toEqual([
      [fx.org.id, true],
      [org2.id, true],
    ]);
  });

  test("google-slides: indexed readTool, cached standing/tableCells, and parallel googleSlideRequests", async () => {
    const fx = await openFixture();
    const deck: RawPresentation = {
      presentationId: DECK_ID,
      title: "Indexed Deck",
      revisionId: "r1",
      slides: [
        {
          objectId: "s1",
          pageElements: [
            box("t1", "Hello title", "TITLE"),
            {
              objectId: "tb1",
              table: {
                rows: 3,
                columns: 2,
                tableRows: [0, 1, 2].map((r) => ({
                  tableCells: [0, 1].map((c) => ({
                    location: { rowIndex: r, columnIndex: c },
                    text: {
                      textElements: [{ startIndex: 0, endIndex: 5, textRun: { content: `R${r}C${c}\n`, style: {} } }],
                    },
                  })),
                })),
              },
            },
          ],
          slideProperties: { notesPage: { pageElements: [box("n1", "Remember metrics", "BODY")] } },
        },
      ],
    };
    const cloneDeck = structuredClone(deck);
    const reqs = withNames(
      [
        {
          insertTableRows: {
            tableObjectId: "tb1",
            cellLocation: { rowIndex: 2, columnIndex: 0 },
            insertBelow: true,
            number: 2,
          },
        },
        {
          insertText: {
            objectId: "tb1",
            cellLocation: { rowIndex: 3, columnIndex: 0 },
            insertionIndex: 0,
            text: "NewA",
          },
        },
        {
          insertText: {
            objectId: "tb1",
            cellLocation: { rowIndex: 4, columnIndex: 1 },
            insertionIndex: 0,
            text: "NewB",
          },
        },
        { replaceAllText: { containsText: { text: "Hello" }, replaceText: "Hi" } },
      ],
      "new",
    );
    const planA = planSlides(deck, reqs);
    const planB = planSlides(cloneDeck, reqs);
    expect(planA).toEqual(planB);
    expect(standing(deck, "tb1")).toBe(standing(cloneDeck, "tb1"));
    expect(standing(deck, "missing_id")).toBeNull();

    // withAfter + stillThere on multi-cell edit match across cached & fresh models.
    const cellReqs = withNames(
      [
        {
          insertText: { objectId: "tb1", cellLocation: { rowIndex: 0, columnIndex: 0 }, insertionIndex: 0, text: "X" },
        },
        {
          insertText: { objectId: "tb1", cellLocation: { rowIndex: 1, columnIndex: 1 }, insertionIndex: 0, text: "Y" },
        },
      ],
      "c",
    );
    const cellPlan = planSlides(deck, cellReqs);
    const unchanged = cellPlan.changes.map((c) => ({ ...c, text: c.old }));
    const kept = withAfter(unchanged, deck, true);
    const model = readPresentation(deck);
    expect(kept.every((c) => stillThere(deck, model, c, kept))).toBe(true);

    // readTool via Composio tool source formats title, table cells, and speaker notes accurately.
    const mock = composioSlidesMock(structuredClone(deck.slides ?? []), ["ca_1"]);
    const conn = await connectSlides(fx, "ca_1", "ana@acme.com", "google_slides");
    const source = createComposioSlidesToolSource({ composio: { client: mock.client } });
    const ctx = await runContext(fx);
    const readDef = (await source.tools(ctx)).find((t) => t.name === "google_slides_slides_read");
    if (!readDef) throw new Error("missing slides_read");
    const readOut = await readDef.execute({ presentation: DECK_LINK }, ctx);
    expect(readOut.content).toContain('- t1 TITLE\n  "Hello title"');
    expect(readOut.content).toContain('  cell 0,0 "R0C0"');
    expect(readOut.content).toContain('- n1 speaker notes\n  "Remember metrics"');

    // googleSlideRequests runs edits + asked + readShared in parallel without regressions.
    const reqList = await googleSlideRequests(
      { db: fx.db, composio: { client: mock.client } },
      { actorId: fx.owner.id, orgId: fx.org.id },
      { documentId: DECK_ID, channelId: fx.general.id },
    );
    expect(reqList.documentId).toBe(DECK_ID);
    expect(reqList.unread).toBe(false);
    expect(conn.id).toBeTruthy();
  });
});
