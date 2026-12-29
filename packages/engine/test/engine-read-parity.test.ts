import { afterEach, describe, expect, test } from "bun:test";
import { sign as edSign, verify as edVerify, generateKeyPairSync } from "node:crypto";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  accessMatrix,
  allowAuditPurge,
  buildEvidencePack,
  collectAudit,
  createChannel,
  createEvidenceSources,
  createRole,
  getAccessReview,
  getGovernanceOverview,
  governanceEvidenceSources,
  grantScopes,
  listAccessReviews,
  listAudit,
  listMarketplaceCatalog,
  listMissions,
  listOrgMemoryRows,
  pendingConnectors,
  postPersonMessage,
  readZip,
  sectionsUsage,
  setAgentAccess,
  setMemberRoles,
  sidebarUsage,
  updateGuardrailPolicies,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

function must<T>(v: T | undefined, label = "value"): T {
  if (v === undefined) throw new Error(`Expected ${label}`);
  return v;
}

describe("collectAudit parity and batching", () => {
  test("matches paginated listAudit across filters, masking, waiting and truncation in a single audit_log scan", async () => {
    f = await setup();
    await f.db.transaction(async (tx) => {
      await allowAuditPurge(tx, "test");
      await tx.delete(schema.auditLog);
    });
    const role = await createRole(f.db, f.owner.id, f.org.id, { name: "Auditor", permissions: ["view_audit"] });
    const reader = await addMember(f.db, f.org.id, "member", "auditor");
    await setMemberRoles(f.db, f.owner.id, f.org.id, reader.id, [role.id]);
    const priv = await createChannel(f.db, f.owner.id, f.org.id, { name: "board", visibility: "private" });

    // Seed 260 rows (> AUDIT_PAGE_MAX = 200) including hidden private-channel calls and personal connection rows.
    const batch = Array.from({ length: 260 }, (_, i) => ({
      orgId: f.org.id,
      actorType: "agent" as const,
      actorId: f.agent.id,
      action: "tool.call",
      targetType: "tool",
      targetId: "create_issue",
      channelId: i % 4 === 0 ? priv.id : f.general.id,
      details: {
        kind: "internal",
        title: i % 4 === 0 ? `SecretBoard Needle ${i}` : `Public Needle ${i}`,
        ...(i === 5 ? { personalOf: f.owner.id } : {}),
      },
      outcome: "done" as const,
    }));
    await f.db.insert(schema.auditLog).values(batch);

    // Add one pending approval waiting row.
    const [pendingApp] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: f.general.id,
        toolUseId: "tu_wait",
        tool: "github_merge",
        scope: "repo:write",
        params: {},
        actionHash: "h_wait",
        title: "Merge PR #99",
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      })
      .returning({ id: schema.approvals.id });
    await f.db.insert(schema.auditLog).values({
      orgId: f.org.id,
      actorType: "agent",
      actorId: f.agent.id,
      action: "tool.call",
      targetType: "tool",
      targetId: "github_merge",
      channelId: f.general.id,
      details: { kind: "external", approvalId: pendingApp?.id, title: "Merge PR #99" },
      outcome: "pending",
    });

    // Reference paginated collection via listAudit.
    const pagedAll = [];
    let before: string | undefined;
    do {
      const p = await listAudit(f.db, reader.id, f.org.id, { before, limit: 200 }, { recordRead: false });
      pagedAll.push(...p.rows);
      before = p.next ?? undefined;
    } while (before);

    let collectedAll: Awaited<ReturnType<typeof collectAudit>> | undefined;
    const allStmts = await statementsDuring(async () => {
      collectedAll = await collectAudit(f.db, reader.id, f.org.id, {}, 500);
    });
    const collected = must(collectedAll, "collectedAll");
    expect(collected.truncated).toBe(false);
    expect(collected.rows).toEqual(pagedAll);
    // One audit_log main fetch + one audit.annotated lookup (not 2+ pages).
    const auditSelects = allStmts.filter((s) => s.includes('from "audit_log"'));
    expect(auditSelects.length).toBeLessThanOrEqual(2);

    // Exact cap vs truncated.
    const capped = await collectAudit(f.db, reader.id, f.org.id, {}, 250);
    expect(capped.rows).toHaveLength(250);
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toEqual(pagedAll.slice(0, 250));

    // q post-filter hides private-channel titles for non-admin reader.
    const byQ = await collectAudit(f.db, reader.id, f.org.id, { q: "Needle" }, 500);
    expect(byQ.rows.every((r) => String(r.details.title ?? "").startsWith("Public Needle"))).toBe(true);
    expect(byQ.truncated).toBe(false);

    // waiting filter parity.
    const waitingList = await listAudit(f.db, f.owner.id, f.org.id, { waiting: true }, { recordRead: false });
    const waitingCollect = await collectAudit(f.db, f.owner.id, f.org.id, { waiting: true }, 50);
    expect(waitingCollect.rows).toEqual(waitingList.rows);
    expect(waitingCollect.rows).toHaveLength(1);
  });
});

describe("audit-evidence projections, batching and signing", () => {
  test("approvals skips TOAST columns, histories share one scan, accessReviews matches getAccessReview, and sign runs once", async () => {
    f = await setup();
    const at = new Date("2026-01-10T12:00:00Z");
    const range = { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-02-01T00:00:00Z") };

    const agent2 = must(
      (
        await f.db
          .insert(schema.agents)
          .values({
            orgId: f.org.id,
            name: "Ops",
            handle: "ops",
            role: "Ops",
            instructions: "Run ops",
            model: f.agent.model,
            credentialId: f.agent.credentialId,
            brain: f.agent.brain,
          })
          .returning()
      )[0],
      "agent2",
    );
    const conn = must(
      (
        await f.db
          .insert(schema.connectorConnections)
          .values({
            orgId: f.org.id,
            connector: "github",
            label: "GitHub",
            toolPrefix: "github",
            serverUrl: "https://mcp.github.com",
            authType: "none",
          })
          .returning()
      )[0],
      "conn",
    );

    // Only f.agent retains the GitHub grant; agent2's grant was revoked after review 2.
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: conn.id, scope: "github:repo.read" }]);

    const rev1 = must(
      (
        await f.db
          .insert(schema.accessReviews)
          .values({
            orgId: f.org.id,
            period: "2026-01-a",
            status: "done",
            openedAt: new Date("2026-01-05T00:00:00Z"),
            openedBy: f.owner.id,
            closedAt: new Date("2026-01-06T00:00:00Z"),
            closedBy: f.owner.id,
          })
          .returning()
      )[0],
      "rev1",
    );
    const rev2 = must(
      (
        await f.db
          .insert(schema.accessReviews)
          .values({
            orgId: f.org.id,
            period: "2026-01-b",
            status: "open",
            openedAt: new Date("2026-01-12T00:00:00Z"),
            openedBy: f.owner.id,
          })
          .returning()
      )[0],
      "rev2",
    );
    await f.db.insert(schema.accessReviewItems).values([
      {
        orgId: f.org.id,
        reviewId: rev1.id,
        agentId: f.agent.id,
        connectionId: conn.id,
        scope: "github:repo.read",
        decision: "keep",
        decidedBy: f.owner.id,
        decidedAt: at,
      },
      {
        orgId: f.org.id,
        reviewId: rev2.id,
        agentId: agent2.id,
        connectionId: conn.id,
        scope: "github:repo.read",
        decision: "cut",
        decidedBy: f.owner.id,
        decidedAt: at,
      },
    ]);

    await f.db.insert(schema.approvals).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: f.general.id,
      toolUseId: "tu_1",
      tool: "github_merge",
      scope: "github:repo.write",
      params: { huge: "X".repeat(10_000) },
      actionHash: "h1",
      title: "Merge PR #1",
      detail: "D".repeat(10_000),
      why: "W".repeat(5_000),
      result: { output: "R".repeat(10_000) },
      status: "approved",
      decidedByUserId: f.owner.id,
      decidedAt: at,
      createdAt: at,
      expiresAt: new Date("2026-01-11T00:00:00Z"),
    });

    await f.db.insert(schema.auditLog).values([
      {
        orgId: f.org.id,
        actorType: "person",
        actorId: f.owner.id,
        action: "guardrails.policies_updated",
        targetType: "organization",
        targetId: f.org.id,
        details: { after: { dlp: { mode: "block" } } },
        createdAt: at,
      },
      {
        orgId: f.org.id,
        actorType: "person",
        actorId: f.owner.id,
        action: "organization.approvals_level",
        targetType: "organization",
        targetId: f.org.id,
        details: { approvalsLevel: "risky" },
        createdAt: at,
      },
    ]);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    let keyLoads = 0;
    let signOps = 0;
    const sources = createEvidenceSources(
      f.db,
      { actorId: f.owner.id },
      governanceEvidenceSources(f.db, {
        actorId: f.owner.id,
        signingKey: async () => {
          keyLoads++;
          return {
            keyId: "k-test-1",
            publicKey: pem,
            sign: (text) => {
              signOps++;
              return edSign(null, Buffer.from(text, "utf8"), privateKey).toString("base64");
            },
          };
        },
      }),
    );

    // 1. Approvals projection excludes TOAST columns (params, detail, why, result).
    const approvalStmts = await statementsDuring(() => sources.approvals(f.org.id, range));
    const approvalSelect = approvalStmts.find((s) => s.includes('from "approvals"')) ?? "";
    expect(approvalSelect).not.toContain('"params"');
    expect(approvalSelect).not.toContain('"detail"');
    expect(approvalSelect).not.toContain('"why"');
    expect(approvalSelect).not.toContain('"result"');

    // 2. Guardrail + approval-rule histories share one audit_log scan without auditRowsShown joins.
    const histStmts = await statementsDuring(() =>
      Promise.all([sources.guardrailHistory(f.org.id, range), sources.approvalRulesHistory(f.org.id, range)]),
    );
    expect(histStmts.filter((s) => s.includes('from "audit_log"'))).toHaveLength(1);
    expect(histStmts.some((s) => s.includes('from "agents"'))).toBe(false);
    expect(histStmts.some((s) => s.includes('from "users"'))).toBe(false);

    // 3. Batched accessReviews matches per-review getAccessReview output exactly (including cut-grant connection parity).
    const summaries = await listAccessReviews(f.db, f.owner.id, f.org.id);
    const expectedReviews = [];
    for (const s of [...summaries].reverse()) {
      const detail = await getAccessReview(f.db, f.owner.id, f.org.id, s.id);
      expectedReviews.push({
        review: detail.review,
        items: detail.items.map(({ canDecide, cuttable, currentlyGranted, ...item }) => item),
      });
    }
    let batchedReviews: Awaited<ReturnType<typeof sources.accessReviews>> | undefined;
    const reviewStmts = await statementsDuring(async () => {
      batchedReviews = await sources.accessReviews(f.org.id, range);
    });
    expect(batchedReviews).toEqual({ available: true, reviews: expectedReviews });
    // One summary-counts query inside listAccessReviews + one batched item load (never N per-review loads).
    expect(reviewStmts.filter((s) => s.includes('from "access_review_items"'))).toHaveLength(2);
    expect(reviewStmts.filter((s) => s.includes('from "access_review_items"') && !s.includes("group by"))).toHaveLength(
      1,
    );

    // 4. Full pack loads signingKey once and signs once (no dummy empty sign).
    const pack = await buildEvidencePack(sources, f.org.id, range, "en", {
      generatedBy: { id: f.owner.id, name: f.owner.name },
      generatedAt: new Date("2026-02-02T00:00:00Z"),
    });
    expect(keyLoads).toBe(1);
    expect(signOps).toBe(1);
    const entries = new Map(readZip(pack.bytes, { maxFiles: 100, maxBytes: 50_000_000 }).map((e) => [e.path, e.data]));
    const readme = new TextDecoder().decode(entries.get("README.md"));
    expect(readme).toContain("k-test-1");
    const sig = JSON.parse(new TextDecoder().decode(entries.get("manifest.sig"))) as {
      signature: string;
      publicKey: string;
    };
    const manifestBytes = must(entries.get("manifest.json"), "manifest.json");
    expect(edVerify(null, manifestBytes, sig.publicKey, Buffer.from(sig.signature, "base64"))).toBe(true);
  });
});

describe("TOAST projections and parallel API reads", () => {
  test("listOrgMemoryRows omits agents.instructions while enforcing details and playbook visibility", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: bia.id });
    await f.db
      .update(schema.agents)
      .set({ ownerUserId: f.owner.id, audienceMode: "owner", instructions: "SECRET_INSTRUCTIONS" })
      .where(eq(schema.agents.id, f.agent.id));
    await f.db.insert(schema.contextItems).values([
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        scopeType: "agent",
        kind: "fact",
        status: "active",
        content: "Public fact of private agent",
        channelIds: [f.general.id],
        createdByKind: "agent",
        createdById: f.agent.id,
      },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        scopeType: "agent",
        kind: "lesson",
        status: "active",
        content: "Private playbook lesson",
        channelIds: [f.general.id],
        createdByKind: "agent",
        createdById: f.agent.id,
      },
    ]);

    let ownerRes: Awaited<ReturnType<typeof listOrgMemoryRows>> | undefined;
    const stmts = await statementsDuring(async () => {
      ownerRes = await listOrgMemoryRows(f.db, f.owner.id, f.org.id, 300);
    });
    expect(must(ownerRes, "ownerRes").items).toHaveLength(2);
    const joinSql = stmts.find((s) => s.includes('from "context_items"')) ?? "";
    expect(joinSql).not.toContain('"agents"."instructions"');

    // Non-owner member cannot see details of an owner-only agent.
    const biaRes = await listOrgMemoryRows(f.db, bia.id, f.org.id, 300);
    expect(biaRes.items).toHaveLength(0);
  });

  test("listMarketplaceCatalog skips unstamped TOAST blobs while preserving stamped origin diffing", async () => {
    f = await setup();
    await f.db.insert(schema.agents).values({
      orgId: f.org.id,
      name: "Plain Bot",
      handle: "plain",
      role: "Helper",
      instructions: "HUGE_UNSTAMPED_INSTRUCTIONS",
      model: f.agent.model,
      credentialId: f.agent.credentialId,
      brain: f.agent.brain,
      marketplaceSource: null,
    });
    await f.db.insert(schema.skills).values({
      orgId: f.org.id,
      slug: "local-skill",
      name: "Local Skill",
      description: "Local",
      body: "HUGE_UNSTAMPED_BODY",
      source: "manual",
      marketplaceSource: null,
    });

    let catalog: Awaited<ReturnType<typeof listMarketplaceCatalog>> | undefined;
    const stmts = await statementsDuring(async () => {
      catalog = await listMarketplaceCatalog(f.db, f.owner.id, f.org.id, { locale: "en" });
    });
    expect(must(catalog, "catalog").editableAgents.some((a) => a.handle === "plain")).toBe(true);
    const agentSql = stmts.find((s) => s.includes('from "agents"')) ?? "";
    const skillSql = stmts.find((s) => s.includes('from "skills"')) ?? "";
    expect(agentSql.toLowerCase()).toContain("case when");
    expect(skillSql.toLowerCase()).toContain("case when");
  });

  test("getGovernanceOverview reads organization_settings once and excludes hidden/personal approval rules", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, { domains: { mode: "denylist", list: ["bad.example"] } });
    const personalConn = must(
      (
        await f.db
          .insert(schema.connectorConnections)
          .values({
            orgId: f.org.id,
            connector: "crm",
            label: "Bia CRM",
            toolPrefix: "crm",
            serverUrl: "https://crm.example.com",
            authType: "none",
            ownerUserId: bia.id,
          })
          .returning()
      )[0],
      "personalConn",
    );
    await f.db.insert(schema.approvalRules).values([
      { orgId: f.org.id, agentId: f.agent.id, connectionId: null, tool: "deploy", createdByUserId: f.owner.id },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        connectionId: personalConn.id,
        tool: "crm_delete",
        createdByUserId: bia.id,
      },
    ]);

    let view: Awaited<ReturnType<typeof getGovernanceOverview>> | undefined;
    const stmts = await statementsDuring(async () => {
      view = await getGovernanceOverview(f.db, f.owner.id, f.org.id);
    });
    const overview = must(view, "overview");
    expect(overview.config.domains.list).toEqual(["bad.example"]);
    // Owner counts the team rule, not Bia's personal connection rule.
    expect(overview.approvalRulesCount).toBe(1);
    expect(stmts.filter((s) => s.includes('from "organization_settings"'))).toHaveLength(1);
  });

  test("sectionsUsage and sidebarUsage match role-gated channel visibility without querying messages", async () => {
    f = await setup();
    const role = await createRole(f.db, f.owner.id, f.org.id, { name: "Eng", permissions: ["read"] });
    const member = await addMember(f.db, f.org.id, "member", "bia");
    await setMemberRoles(f.db, f.owner.id, f.org.id, member.id, [role.id]);

    const cat = must(
      (
        await f.db.insert(schema.channelCategories).values({ orgId: f.org.id, name: "Eng", position: 0 }).returning()
      )[0],
      "cat",
    );
    const rolePriv = await createChannel(f.db, f.owner.id, f.org.id, {
      name: "eng-priv",
      visibility: "private",
      audienceRoleIds: [role.id],
      categoryId: cat.id,
    });
    const secretPriv = await createChannel(f.db, f.owner.id, f.org.id, {
      name: "secret-priv",
      visibility: "private",
      categoryId: cat.id,
    });

    const addUsage = async (channelId: string, tokens: number) => {
      const trig = crypto.randomUUID();
      const run = must(
        (
          await f.db
            .insert(schema.agentRuns)
            .values({
              orgId: f.org.id,
              agentId: f.agent.id,
              channelId,
              threadRootId: trig,
              triggerMessageId: trig,
              trigger: "mention",
              hop: 1,
            })
            .returning({ id: schema.agentRuns.id })
        )[0],
        "run",
      );
      await f.db.insert(schema.usageRecords).values({
        orgId: f.org.id,
        agentId: f.agent.id,
        kind: "agent",
        runId: run.id,
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        requestedModel: "claude-sonnet-5-5",
        inputTokens: tokens,
        outputTokens: 0,
        costNanoUsd: 100_000_000,
        billedTo: "org",
      });
    };
    await addUsage(rolePriv.id, 300);
    await addUsage(secretPriv.id, 900);

    let sec: Awaited<ReturnType<typeof sectionsUsage>> | undefined;
    const secStmts = await statementsDuring(async () => {
      sec = await sectionsUsage(f.db, member.id, f.org.id);
    });
    const engSec = must(sec, "sec").sections.find((s) => s.categoryId === cat.id);
    // Role-gated private channel counts (300); non-member private channel (900) does not.
    expect(engSec?.usage.tokens).toBe(300);
    expect(engSec?.usage.costUsd).toBeNull();
    expect(secStmts.some((s) => s.includes('from "messages"'))).toBe(false);
    expect(secStmts.some((s) => s.includes('from "channel_reads"'))).toBe(false);

    // Owner sees both (1200) and cost.
    const ownerSec = await sectionsUsage(f.db, f.owner.id, f.org.id);
    expect(ownerSec.sections.find((s) => s.categoryId === cat.id)?.usage.tokens).toBe(1200);
    expect(ownerSec.sections.find((s) => s.categoryId === cat.id)?.usage.costUsd).toBeCloseTo(0.2, 6);

    // sidebarUsage ignores private channels not visible and non-UUID ids safely.
    const side = await sidebarUsage(f.db, member.id, f.org.id, [
      { key: "s1", channelIds: [rolePriv.id, secretPriv.id, "not-a-uuid"] },
    ]);
    expect(side.sections).toEqual([expect.objectContaining({ key: "s1" })]);
    expect(side.sections[0]?.usage.tokens).toBe(300);
  });

  test("accessMatrix and pendingConnectors preserve exact states across multiple agents and connectors", async () => {
    f = await setup();
    const agent2 = must(
      (
        await f.db
          .insert(schema.agents)
          .values({
            orgId: f.org.id,
            name: "QA",
            handle: "qa",
            role: "QA",
            instructions: "Test",
            model: f.agent.model,
            credentialId: f.agent.credentialId,
            brain: f.agent.brain,
          })
          .returning()
      )[0],
      "agent2",
    );
    const gh = must(
      (
        await f.db
          .insert(schema.connectorConnections)
          .values({
            orgId: f.org.id,
            connector: "github",
            label: "GitHub",
            toolPrefix: "github",
            serverUrl: "https://mcp.github.com",
            authType: "none",
          })
          .returning()
      )[0],
      "gh",
    );
    await setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
      all: false,
      connectors: { [gh.id]: true },
      scopes: [{ connectionId: null, scope: "drive:read" }],
      tools: { allow: [], deny: [] },
    });
    await setAgentAccess(f.db, f.owner.id, f.org.id, agent2.id, {
      all: false,
      connectors: {},
      scopes: [{ connectionId: null, scope: "issues:write" }],
      tools: { allow: [], deny: [] },
    });

    const matrix = await accessMatrix(f.db, f.owner.id, f.org.id);
    expect(matrix.cells[f.agent.id]?.["builtin|read_artifact"]).toBe("granted");
    expect(matrix.cells[f.agent.id]?.["builtin|create_issue"]).toBe("off");
    expect(matrix.cells[agent2.id]?.["builtin|read_artifact"]).toBe("off");
    expect(matrix.cells[agent2.id]?.["builtin|create_issue"]).toBe("granted");

    // f.agent has GitHub granted but not offered -> loading: true; agent2 has no GitHub grant -> not enabled.
    const p1 = await pendingConnectors(f.db, f.org.id, new Set(), f.agent.id);
    const p2 = await pendingConnectors(f.db, f.org.id, new Set(), agent2.id);
    expect(p1).toEqual([expect.objectContaining({ label: "GitHub", loading: true })]);
    expect(p2).toEqual([expect.objectContaining({ label: "GitHub" })]);
    expect(p2[0]?.loading).toBeUndefined();
  });

  test("listMissions folds running tasks, deliveries and pending commands into one UNION ALL count query", async () => {
    f = await setup();
    const viewer = await addMember(f.db, f.org.id, "member", "bia");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: viewer.id });

    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Start mission",
    });
    const m = must(
      (
        await f.db
          .insert(schema.missions)
          .values({
            orgId: f.org.id,
            channelId: f.general.id,
            threadRootId: root.id,
            agentId: f.agent.id,
            ownerId: f.owner.id,
            title: "Ship parity",
            goal: "Verify folded counts",
            status: "active",
            mainSessionId: crypto.randomUUID(),
          })
          .returning()
      )[0],
      "mission",
    );
    await f.db.insert(schema.missionDecisions).values([
      { orgId: f.org.id, missionId: m.id, question: "Q1", options: ["A"], status: "pending" },
      { orgId: f.org.id, missionId: m.id, question: "Q2", options: ["A"], status: "provisional" },
    ]);
    await f.db.insert(schema.missionReviews).values({
      orgId: f.org.id,
      missionId: m.id,
      title: "R1",
      summary: "S",
      status: "pending",
    });
    await f.db.insert(schema.missionDeliveries).values([
      { orgId: f.org.id, missionId: m.id, summary: "D1", status: "pending" },
      { orgId: f.org.id, missionId: m.id, summary: "D2", status: "accepted" },
    ]);
    await f.db.insert(schema.missionEvents).values([
      { orgId: f.org.id, missionId: m.id, kind: "command_prompt", data: { promptId: "open-1" } },
      { orgId: f.org.id, missionId: m.id, kind: "command_prompt", data: { promptId: "done-1" } },
      { orgId: f.org.id, missionId: m.id, kind: "command_decided", data: { promptId: "done-1" } },
      {
        orgId: f.org.id,
        missionId: m.id,
        kind: "command_prompt",
        data: { promptId: "expired-1" },
        createdAt: new Date(Date.now() - 24 * 3600_000),
      },
    ]);
    const machine = must(
      (await f.db.insert(schema.machines).values({ orgId: f.org.id, name: "DevBox", kind: "host" }).returning())[0],
      "machine",
    );
    await f.db.insert(schema.machineTasks).values([
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        machineId: machine.id,
        channelId: f.general.id,
        missionId: m.id,
        title: "Active work",
        executor: "claude",
        status: "running",
      },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        machineId: machine.id,
        channelId: f.general.id,
        missionId: m.id,
        title: "Finished work",
        executor: "claude",
        status: "running",
        endedAt: new Date(),
      },
    ]);

    let ownerList: Awaited<ReturnType<typeof listMissions>> | undefined;
    const stmts = await statementsDuring(async () => {
      ownerList = await listMissions({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);
    });
    const list = must(ownerList, "ownerList");
    expect(list.missions).toHaveLength(1);
    expect(list.missions[0]?.runningTasks).toBe(1);
    expect(list.missions[0]?.pending).toMatchObject({
      decisions: 1,
      provisional: 1,
      reviews: 1,
      deliveries: 1,
      commands: 1,
    });
    // Folded UNION ALL carries all 5 count branches; no standalone count queries for tasks, deliveries or commands.
    const unionQueries = stmts.filter((s) => s.includes("union all"));
    expect(unionQueries).toHaveLength(1);
    expect(unionQueries[0]).toContain('"machine_tasks"');
    expect(unionQueries[0]).toContain('"mission_deliveries"');
    expect(unionQueries[0]).toContain('"mission_events"');
    expect(
      stmts.filter(
        (s) => s.includes('from "mission_deliveries"') && s.includes("group by") && !s.includes("union all"),
      ),
    ).toHaveLength(0);
    expect(stmts.filter((s) => s.includes('from "machine_tasks"') && !s.includes("union all"))).toHaveLength(0);

    // Non-acting viewer does not see pending commands or deliveries.
    const viewerList = await listMissions({ db: f.db, pubsub: f.pubsub }, viewer.id, f.org.id);
    expect(viewerList.missions[0]?.pending).toMatchObject({
      decisions: 1,
      provisional: 1,
      reviews: 1,
      deliveries: 0,
      commands: 0,
    });
  });
});
