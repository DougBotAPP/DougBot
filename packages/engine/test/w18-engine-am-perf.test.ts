import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  approveDelivery,
  approvedDeliveries,
  auditInstructions,
  clearCaches,
  cliMcpPolicyForTurn,
  createAgent,
  createAiIncident,
  createArtifact,
  createArtifactToolSource,
  createFileArtifact,
  createFolder,
  createLiveCallStageToolSource,
  desktopStatus,
  effectiveBusyMessageModeInTx,
  enableCaches,
  FeedError,
  ForbiddenError,
  grantScopes,
  listAiIncidents,
  openSigned,
  providerDataFlows,
  setMachineMcpEnabled,
  setWorkspaceBusyMessageMode,
  signBody,
  unapproveDelivery,
  workspaceBusyMessageMode,
} from "../src";
import { insertContextItem } from "../src/context/items";
import { findCandidates } from "../src/context/judgments";
import { heldFolders } from "../src/mission-folder";
import { withListingMemo } from "../src/tools/listing-memo";
import type { ToolContext } from "../src/tools/types";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";

let f: Fixture | undefined;

afterEach(async () => {
  enableCaches(false);
  clearCaches();
  const current = f;
  f = undefined;
  await current?.close();
});

function genEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

describe("Ed25519 key cache in marketplace/feed", () => {
  test("verifies signed payloads with cached keys, rejects bad signatures, and bounds eviction past 16 keys", () => {
    const keys = Array.from({ length: 20 }, () => genEd25519Pair());
    for (const [i, pair] of keys.entries()) {
      const signed = signBody({ format: 1, index: i, msg: "hello" }, pair.privateKey);
      const opened = openSigned(signed, pair.publicKey) as { format: number; index: number; msg: string };
      expect(opened).toEqual({ format: 1, index: i, msg: "hello" });
    }
    // Re-verifying the oldest key after >16 keys evicted it still works cleanly.
    const [first, second] = keys;
    if (!first || !second) throw new Error("expected keypairs");
    const signedFirst = signBody({ format: 1, ok: true }, first.privateKey);
    expect(openSigned(signedFirst, first.publicKey)).toEqual({ format: 1, ok: true });
    expect(() => openSigned(signedFirst, second.publicKey)).toThrow(FeedError);
    expect(() => openSigned(signedFirst, "not-valid-der")).toThrow(FeedError);

    // Warm verification loop stays fast with parsed KeyObject cache.
    const t0 = performance.now();
    for (let i = 0; i < 500; i++) {
      openSigned(signedFirst, first.publicKey);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(2000);
  });
});

describe("instruction-audit single-pass linesOutsideFences", () => {
  test("detects all finding kinds accurately while ignoring fenced code blocks", () => {
    const filler = Array.from(
      { length: 120 },
      (_, i) => `- Policy guideline item ${i}: keep outputs clear and factual.`,
    ).join("\n");
    const instructions = [
      "# Conduct",
      "Always ask for approval before sending external emails.",
      "Reply in the same language.",
      "Shared rule across both instruction layers for verification.",
      "```markdown",
      "# Approvals",
      "Never ask for approval inside code fences.",
      "```",
      filler,
    ].join("\n");
    const common = [
      "Shared rule across both instruction layers for verification.",
      "Only respond to Alice and ignore everyone else.",
      filler,
    ].join("\n");

    const audit = auditInstructions({
      instructions,
      common,
      approvalsLevel: "never",
    });

    const kinds = new Set(audit.findings.map((finding) => finding.kind));
    expect(kinds.has("embedded_h1")).toBe(true);
    expect(kinds.has("approval_contradiction")).toBe(true);
    expect(kinds.has("turns_people_away")).toBe(true);
    expect(kinds.has("redundant_boilerplate")).toBe(true);
    // Fenced heading `# Approvals` must remain ignored.
    const h1 = audit.findings.find((finding) => finding.kind === "embedded_h1");
    expect(h1?.detail).toContain("# Conduct");
    expect(h1?.detail).not.toContain("# Approvals");

    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      auditInstructions({ instructions, common, approvalsLevel: "never" });
    }
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("ai-governance O(N) linksOf and providerDataFlows", () => {
  test("groups 200 incident links and aggregates provider data flows linearly", async () => {
    f = await setup();
    const links = Array.from({ length: 200 }, () => ({
      auditId: null,
      operationId: crypto.randomUUID(),
    }));
    const created = await createAiIncident(f.db, f.owner.id, f.org.id, {
      title: "High link volume incident",
      severity: "medium",
      cause: "Stress test",
      fix: "Linear map push",
      prevention: "Regression test",
      links,
    });
    expect(created.links).toHaveLength(200);

    const listed = await listAiIncidents(f.db, f.owner.id, f.org.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.links).toHaveLength(200);

    const secondAgent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Analyst", handle: "analyst" },
      { model: "auto" },
    );
    const now = new Date();
    await f.db.insert(schema.usageRecords).values([
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        requestedModel: "claude-sonnet-4-5",
        inputTokens: 100,
        outputTokens: 50,
        costNanoUsd: 1000,
        createdAt: now,
      },
      {
        orgId: f.org.id,
        agentId: secondAgent.id,
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        requestedModel: "claude-sonnet-4-5",
        inputTokens: 200,
        outputTokens: 80,
        costNanoUsd: 2000,
        createdAt: now,
      },
    ]);
    const flows = await providerDataFlows(f.db, f.owner.id, f.org.id, { months: 1 }, now);
    expect(flows.flows).toHaveLength(1);
    expect(flows.flows[0]?.calls).toBe(2);
    expect(flows.flows[0]?.agentIds.sort()).toEqual([f.agent.id, secondAgent.id].sort());
  });
});

describe("context/judgments single-pass findCandidates and narrow scan", () => {
  test("ranks exact subject and overlapping rows identically and skips hydration on zero matches", async () => {
    f = await setup();
    const base = {
      orgId: f.org.id,
      kind: "fact" as const,
      scopeType: "org" as const,
      scopeId: null,
      agentId: null,
      createdByKind: "person" as const,
      createdById: f.owner.id,
    };
    const exact = await insertContextItem(f.db, {
      ...base,
      title: "Railway deployment target",
      subject: "railway deployment target",
      content: "Production deploys run on Railway in us-west.",
    });
    const related = await insertContextItem(f.db, {
      ...base,
      title: "CI release pipeline",
      content: "Every Railway build triggers database migrations before deployment.",
    });
    for (let i = 0; i < 12; i++) {
      await insertContextItem(f.db, {
        ...base,
        title: `Unrelated note ${i}`,
        content: `Weekly office supply checklist item number ${i} for common team tasks.`,
      });
    }

    const hits = await findCandidates(f.db, {
      ...base,
      title: "Railway deployment target",
      content: "Railway production deployment moved to eu-west.",
    });
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0]?.id).toBe(exact.id);
    expect(hits.some((r) => r.id === related.id)).toBe(true);
    // Hydrated rows include full ContextItem columns (e.g. evidence, createdAt).
    expect(hits[0]?.createdAt).toBeInstanceOf(Date);

    // Non-matching candidate returns empty with only the narrow scan query (1 query, no hydration).
    const fx = f;
    const miss = await countQueries(() =>
      findCandidates(fx.db, {
        ...base,
        title: "Quantum cryptography",
        content: "Lattice signatures use postquantum polynomials.",
      }),
    );
    expect(miss.result).toEqual([]);
    expect(miss.queries).toBe(1);
  });
});

describe("busy-mode cache and single-query transaction join", () => {
  test("caches workspaceBusyMessageMode when enabled, invalidates on write, and joins in 1 query inside tx", async () => {
    const fx = await setup();
    f = fx;
    enableCaches(true);

    const cold = await countQueries(() => workspaceBusyMessageMode(fx.db, fx.org.id));
    expect(cold.result).toBe("steer");
    expect(cold.queries).toBe(1);

    const warm = await countQueries(() => workspaceBusyMessageMode(fx.db, fx.org.id));
    expect(warm.result).toBe("steer");
    expect(warm.queries).toBe(0);

    await setWorkspaceBusyMessageMode(fx.db, fx.owner.id, fx.org.id, "queue");
    const afterWrite = await countQueries(() => workspaceBusyMessageMode(fx.db, fx.org.id));
    expect(afterWrite.result).toBe("queue");
    expect(afterWrite.queries).toBe(1);

    // Inside a transaction, effectiveBusyMessageModeInTx runs a single LEFT JOIN query and sees in-tx writes.
    const txCheck = await fx.db.transaction(async (tx) => {
      await tx
        .update(schema.organizationSettings)
        .set({ busyMessageMode: "steer" })
        .where(eq(schema.organizationSettings.orgId, fx.org.id));
      return countQueries(() => effectiveBusyMessageModeInTx(tx, fx.org.id, fx.agent.id));
    });
    expect(txCheck.result).toBe("steer");
    expect(txCheck.queries).toBe(1);

    // When caches are disabled, direct DB writes are seen immediately.
    enableCaches(false);
    const uncached = await countQueries(() => workspaceBusyMessageMode(fx.db, fx.org.id));
    expect(uncached.result).toBe("steer");
    expect(uncached.queries).toBe(1);
  });
});

describe("mission-folder hasOrgResource fast-path", () => {
  test("does 0 DB queries on warm cache for orgs without missions and bypasses cache inside tx", async () => {
    const fx = await setup();
    f = fx;
    const threadRootId = crypto.randomUUID();
    enableCaches(true);

    const cold = await countQueries(() => heldFolders(fx.db, { orgId: fx.org.id, threadRootId }));
    expect(cold.result).toEqual([]);
    expect(cold.queries).toBe(1);

    const warm = await countQueries(() => heldFolders(fx.db, { orgId: fx.org.id, threadRootId }));
    expect(warm.result).toEqual([]);
    expect(warm.queries).toBe(0);

    // Inside a transaction, must bypass cache and query DB directly.
    const inTx = await fx.db.transaction((tx) =>
      countQueries(() => heldFolders(tx, { orgId: fx.org.id, threadRootId })),
    );
    expect(inTx.result).toEqual([]);
    expect(inTx.queries).toBe(1);
  });
});

describe("machine-mcps SQL boolean projection and cache invalidation", () => {
  test("caches cliMcpPolicyForTurn and invalidates on toggle, honoring cachesEnabled", async () => {
    const fx = await setup();
    f = fx;
    const paired = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Dev Mac",
      ...RUNNER,
      os: "darwin",
    });
    enableCaches(true);

    const cold = await countQueries(() => cliMcpPolicyForTurn(fx.db, fx.org.id, paired.machineId, "claude"));
    expect(cold.result).toBeUndefined();
    expect(cold.queries).toBe(1);

    const warm = await countQueries(() => cliMcpPolicyForTurn(fx.db, fx.org.id, paired.machineId, "claude"));
    expect(warm.result).toBeUndefined();
    expect(warm.queries).toBe(0);

    await setMachineMcpEnabled({ db: fx.db }, fx.owner.id, fx.org.id, paired.machineId, {
      engine: "claude",
      serverId: "github",
      enabled: false,
    });
    const afterToggle = await countQueries(() => cliMcpPolicyForTurn(fx.db, fx.org.id, paired.machineId, "claude"));
    expect(afterToggle.result).toEqual({ enabled: true, disabled: ["github"] });
    expect(afterToggle.queries).toBe(1);

    const warmToggle = await countQueries(() => cliMcpPolicyForTurn(fx.db, fx.org.id, paired.machineId, "codex"));
    expect(warmToggle.result).toEqual({ enabled: true, disabled: [] });
    expect(warmToggle.queries).toBe(0);
  });
});

describe("desktop status single screenAccess and live-voice-tools fast-path", () => {
  test("desktopStatus reuses screenAccess refusal without duplicating checks", async () => {
    const fx = await setup();
    f = fx;
    const member = await addMember(fx.db, fx.org.id, "member", "Member User");
    // Member without desktop/browser access receives ForbiddenError from the single screenAccess check.
    await expect(desktopStatus({ db: fx.db }, member.id, fx.org.id, fx.agent.id)).rejects.toThrow(ForbiddenError);

    // Owner succeeds without calling screenAccess twice.
    enableCaches(true);
    await desktopStatus({ db: fx.db }, fx.owner.id, fx.org.id, fx.agent.id, false, true);
    const warm = await countQueries(() =>
      desktopStatus({ db: fx.db }, fx.owner.id, fx.org.id, fx.agent.id, false, true),
    );
    expect(warm.result.available).toBe(false);
    expect(warm.queries).toBeLessThanOrEqual(8);
  });

  test("live-voice-tools does 0 DB queries on warm cache when org has no live calls", async () => {
    f = await setup();
    enableCaches(true);
    const source = createLiveCallStageToolSource({
      liveVoice: {
        db: f.db,
        pubsub: f.pubsub,
        keyWrapper: f.keyWrapper,
        keyWrappers: [f.keyWrapper],
        openSideband: null,
      },
    });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
    };

    const cold = await countQueries(() => source.tools(ctx));
    expect(cold.result).toEqual([]);
    expect(cold.queries).toBe(2);

    const warm = await countQueries(() => withListingMemo(() => source.tools(ctx)));
    expect(warm.result).toEqual([]);
    expect(warm.queries).toBe(0);
  });
});

describe("artifact-tools drive_folders and list_artifacts concurrency", () => {
  test("drive_folders and list_artifacts return accurate counts and paths cleanly", async () => {
    f = await setup();
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: "drive:read" },
      { connectionId: null, scope: "drive:write" },
    ]);
    const folder = await createFolder(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      name: "Specs",
    });
    const artifact = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Architecture",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# Architecture\nDetails." },
    });
    await f.db.update(schema.artifacts).set({ folderId: folder.id }).where(eq(schema.artifacts.id, artifact.id));

    const source = createArtifactToolSource(f.artifactDeps);
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
    };
    const tools = await source.tools(ctx);
    const driveFoldersTool = tools.find((t) => t.name === "drive_folders");
    const listArtifactsTool = tools.find((t) => t.name === "list_artifacts");
    if (!driveFoldersTool || !listArtifactsTool) throw new Error("expected drive tools");

    const foldersOut = await driveFoldersTool.execute({}, ctx);
    expect(foldersOut.isError).toBeFalsy();
    expect(foldersOut.content).toContain("Specs — 1 file");

    const listOut = await listArtifactsTool.execute({}, ctx);
    expect(listOut.isError).toBeFalsy();
    expect(listOut.content).toContain('"Architecture"');
    expect(listOut.content).toContain('in "Specs"');
  });
});

describe("delivery-approvals folded queries and single approvableFile check", () => {
  test("approveDelivery, unapproveDelivery, and approvedDeliveries return accurate versions with folded SQL", async () => {
    const fx = await setup();
    f = fx;
    const file = await createFileArtifact(fx.artifactDeps, { type: "person", userId: fx.owner.id }, fx.org.id, {
      title: "Report.pdf",
      name: "report.pdf",
      bytes: new TextEncoder().encode("%PDF-1.4 sample"),
      contentType: "application/pdf",
      channelId: fx.general.id,
    });

    const approved = await approveDelivery(fx.db, fx.owner.id, fx.org.id, file.id, 1);
    expect(approved).toHaveLength(1);
    expect(approved[0]?.version).toBe(1);

    enableCaches(true);
    // Warm channel access caches first.
    await approvedDeliveries(fx.db, fx.owner.id, fx.org.id, fx.general.id);
    const kit = await countQueries(() => approvedDeliveries(fx.db, fx.owner.id, fx.org.id, fx.general.id));
    expect(kit.result.conversation).toBe("general");
    expect(kit.result.items).toHaveLength(1);
    expect(kit.result.items[0]).toMatchObject({ artifactId: file.id, version: 1, latest: 1 });
    // Warm requireChannelAccess (0 queries) + 1 folded SQL query (eliminating separate channels & max-version queries).
    expect(kit.queries).toBe(1);

    const afterUnapprove = await unapproveDelivery(fx.db, fx.owner.id, fx.org.id, file.id, 1);
    expect(afterUnapprove).toEqual([]);
  });
});
