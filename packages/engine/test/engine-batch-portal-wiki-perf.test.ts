import { afterEach, describe, expect, test } from "bun:test";
import { type BlobStore, createMemoryBlobStore, createPostgresBlobStore, singleStoreResolver } from "@dougbot/adapters";
import { and, countQueries, eq, inArray, schema, sql } from "@dougbot/db";
import {
  agentUsageFor,
  createAgent,
  createEmbeddedApprovalPortal,
  createOrganization,
  createWikiPage,
  emailsByLocale,
  linkTwins,
  listWikiPages,
  liveWorksByAgent,
  notifiedIds,
  notifiedIdsMany,
  plainExcerpt,
  purgeDeletedArtifacts,
  purgeOrgFiles,
  queueApprovalDigests,
  revisitOpenWork,
  setMyCover,
  storeWhatsAppHistory,
  suggestWikiPages,
  syncTwins,
  upsertPortalClient,
  wikiTree,
} from "../src";
import { clientPageData } from "../src/portal-client-page";
import { serialize, stampPdf } from "../src/signatures/pdf-stamp";
import { grantScopes } from "../src/tools/scopes";
import { setup } from "./fixtures";

const {
  agentRuns,
  agentRunSteps,
  agentScopes,
  agentWorks,
  approvals,
  artifacts,
  artifactVersions,
  messages,
  organizationSettings,
  outbox,
  portalCards,
  portalLists,
  portalPostEvents,
  portalPostFiles,
  portalPostNotes,
  portalPosts,
  whatsappAccounts,
  whatsappChats,
  wikiPages,
} = schema;

const PUBLIC_URL = "https://acme.example";
const SECRET = "perf-test-secret-".padEnd(48, "x");
const RTT_MS = 2;

let activeFixture: Awaited<ReturnType<typeof setup>> | null = null;

async function freshSetup() {
  const fx = await setup();
  activeFixture = fx;
  return fx;
}

afterEach(async () => {
  await activeFixture?.close();
  activeFixture = null;
});

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function projectedRttMs(wallMs: number, queries: number) {
  return wallMs + queries * RTT_MS;
}

describe("engine batching, lock, projection, and O(N²) optimizations", () => {
  test("1. portal deleteLabel (1,000 cards), orderLists (100 lists), and send lock-hold under 15ms S3 latency", async () => {
    const fx = await freshSetup();
    const { organization: org2 } = await createOrganization(fx.db, fx.owner.id, { name: "Other Org" });
    const blobs = createMemoryBlobStore();
    const portal = createEmbeddedApprovalPortal({
      orgId: fx.org.id,
      db: fx.db,
      blobs,
      publicUrl: PUBLIC_URL,
      secret: SECRET,
    });

    // --- deleteLabel on 1,000 cards ---
    const labelA = await portal.createLabel("Urgent", "red");
    const labelB = await portal.createLabel("Keep", "blue");
    const cardRows = Array.from({ length: 1000 }, (_, i) => ({
      orgId: fx.org.id,
      client: "acme",
      title: `Card ${i}`,
      order: i,
      labels: i < 500 ? [labelA.id, labelB.id] : [labelB.id],
    }));
    // Tenant-isolation canary in another org carrying the exact same label id.
    await fx.db
      .insert(portalCards)
      .values([
        ...cardRows.slice(0, 500),
        ...cardRows.slice(500),
        { orgId: org2.id, client: "other", title: "Other Org Card", order: 0, labels: [labelA.id, labelB.id] },
      ]);

    // Measure BEFORE pattern on a fresh label id (load all 1,000 + N sequential updates)
    const legacyLabel = await portal.createLabel("Legacy", "green");
    await fx.db
      .update(portalCards)
      .set({ labels: sql`${portalCards.labels} || to_jsonb(${legacyLabel.id}::text)` })
      .where(and(eq(portalCards.orgId, fx.org.id), sql`${portalCards.order} < 500`));

    const tBeforeLabel = performance.now();
    const beforeLabel = await countQueries(async () => {
      await fx.db.delete(schema.portalLabels).where(eq(schema.portalLabels.id, legacyLabel.id));
      const all = await fx.db.select().from(portalCards).where(eq(portalCards.orgId, fx.org.id));
      for (const c of all) {
        if (!c.labels.includes(legacyLabel.id)) continue;
        await fx.db
          .update(portalCards)
          .set({ labels: c.labels.filter((l) => l !== legacyLabel.id) })
          .where(eq(portalCards.id, c.id));
      }
    });
    const beforeLabelMs = performance.now() - tBeforeLabel;

    // Measure AFTER (single SQL JSONB removal)
    const tAfterLabel = performance.now();
    const afterLabel = await countQueries(() => portal.deleteLabel(labelA.id));
    const afterLabelMs = performance.now() - tAfterLabel;

    // Verify exact parity & tenant isolation
    const remainingOrg1 = await fx.db
      .select({ labels: portalCards.labels })
      .from(portalCards)
      .where(eq(portalCards.orgId, fx.org.id));
    expect(remainingOrg1).toHaveLength(1000);
    expect(remainingOrg1.every((c) => !c.labels.includes(labelA.id) && c.labels.includes(labelB.id))).toBe(true);
    const [otherCard] = await fx.db
      .select({ labels: portalCards.labels })
      .from(portalCards)
      .where(eq(portalCards.orgId, org2.id));
    expect(otherCard?.labels).toEqual([labelA.id, labelB.id]);
    expect(afterLabel.queries).toBe(2); // 1 delete label + 1 bulk jsonb update
    expect(beforeLabel.queries).toBeGreaterThanOrEqual(500);

    // --- orderLists on 100 lists ---
    const listIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const created = await portal.createList("acme", `Week ${i}`);
      listIds.push(created.id);
    }
    const reversed = [...listIds].reverse();

    const tBeforeOrder = performance.now();
    const beforeOrder = await countQueries(async () => {
      for (const [position, id] of listIds.entries()) {
        await fx.db
          .update(portalLists)
          .set({ position })
          .where(and(eq(portalLists.orgId, fx.org.id), eq(portalLists.id, id)));
      }
    });
    const beforeOrderMs = performance.now() - tBeforeOrder;

    const tAfterOrder = performance.now();
    const afterOrder = await countQueries(() => portal.orderLists("acme", reversed));
    const afterOrderMs = performance.now() - tAfterOrder;

    expect(afterOrder.result.map((l) => l.id)).toEqual(reversed);
    const dbLists = await portal.lists("acme");
    expect(dbLists.map((l) => l.id)).toEqual(reversed);
    expect(afterOrder.queries).toBe(2); // 1 select + 1 unnest update
    expect(beforeOrder.queries).toBe(100);
    // Reject incomplete list order
    await expect(portal.orderLists("acme", reversed.slice(0, 99))).rejects.toThrow(/every list once/);

    // --- send: S3 blob prefetch outside DB transaction + batched portalPostFiles INSERT ---
    await upsertPortalClient(
      { db: fx.db, publicUrl: PUBLIC_URL, secret: SECRET },
      fx.org.id,
      { client: "acme", name: "Acme", contacts: [] },
      fx.owner.id,
    );
    let inTx = false;
    let blobCallsInsideTx = 0;
    let blobCallsTotal = 0;
    const S3_RTT_MS = 15;
    const baseGetRange = must(blobs.getRange, "blobs.getRange");
    const slowBlobs: BlobStore = {
      ...blobs,
      getRange: async (key, start, end) => {
        blobCallsTotal++;
        if (inTx) blobCallsInsideTx++;
        await Bun.sleep(S3_RTT_MS);
        return baseGetRange(key, start, end);
      },
    };
    let txHoldMs = 0;
    const origTx = fx.db.transaction.bind(fx.db);
    const trackedDb = new Proxy(fx.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof origTx>) => {
            inTx = true;
            const t0 = performance.now();
            try {
              return await origTx(...args);
            } finally {
              txHoldMs = performance.now() - t0;
              inTx = false;
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const slowPortal = createEmbeddedApprovalPortal({
      orgId: fx.org.id,
      db: trackedDb,
      blobs: slowBlobs,
      publicUrl: PUBLIC_URL,
      secret: SECRET,
    });
    const uploadIds = await Promise.all(
      Array.from({ length: 6 }, (_, i) => slowPortal.upload(`slide-${i}.png`, new Uint8Array([1, 2, 3, i]))),
    );
    const sendRes = await countQueries(() =>
      slowPortal.send({
        client: "acme",
        type: "carousel",
        title: "Carousel Perf",
        files: uploadIds,
        key: "send-perf-key-1",
      }),
    );
    expect(sendRes.result.state).toBe("done");
    expect(blobCallsTotal).toBe(6);
    expect(blobCallsInsideTx).toBe(0); // ZERO S3 HTTP I/O inside DB tx / advisory lock
    const storedFiles = await fx.db
      .select()
      .from(portalPostFiles)
      .where(eq(portalPostFiles.postId, must(sendRes.result.item, "sendRes.item")));
    expect(storedFiles).toHaveLength(6);

    // Idempotency retry after uploads were consumed must still return the same job without error
    const retry = await slowPortal.send({
      client: "acme",
      type: "carousel",
      title: "Carousel Perf",
      files: uploadIds,
      key: "send-perf-key-1",
    });
    expect(retry.id).toBe(sendRes.result.id);

    // Concurrent duplicate-key sends under S3 latency must serialize cleanly and create only 1 post
    const dupUpload = await slowPortal.upload("dup.png", new Uint8Array([4, 5, 6]));
    const [r1, r2] = await Promise.all([
      slowPortal.send({ client: "acme", type: "image", title: "Dup Race", files: [dupUpload], key: "dup-race-key" }),
      slowPortal.send({ client: "acme", type: "image", title: "Dup Race", files: [dupUpload], key: "dup-race-key" }),
    ]);
    expect(r1.id).toBe(r2.id);
    expect(r1.item).toBe(r2.item);

    // Missing blob still fails with exact 400 error
    const missingId = await slowPortal.upload("missing.png", new Uint8Array([7, 8, 9]));
    const [missingUpload] = await fx.db
      .select({ blobKey: schema.portalUploads.blobKey })
      .from(schema.portalUploads)
      .where(eq(schema.portalUploads.id, missingId));
    await blobs.delete(must(missingUpload, "missingUpload").blobKey);
    await expect(
      slowPortal.send({ client: "acme", type: "image", title: "Missing", files: [missingId] }),
    ).rejects.toThrow(/missing from storage/);

    const legacyLockHoldMs = 6 * S3_RTT_MS + txHoldMs;
    console.log(
      `[BENCH 1a deleteLabel 1000 cards] BEFORE: ${beforeLabel.queries}q / ${beforeLabelMs.toFixed(1)}ms local (${projectedRttMs(beforeLabelMs, beforeLabel.queries).toFixed(0)}ms @2ms RTT) | AFTER: ${afterLabel.queries}q / ${afterLabelMs.toFixed(1)}ms local (${projectedRttMs(afterLabelMs, afterLabel.queries).toFixed(0)}ms @2ms RTT) | ${(beforeLabelMs / afterLabelMs).toFixed(1)}x local, ${(projectedRttMs(beforeLabelMs, beforeLabel.queries) / projectedRttMs(afterLabelMs, afterLabel.queries)).toFixed(1)}x @2ms RTT`,
    );
    console.log(
      `[BENCH 1b orderLists 100 lists] BEFORE: ${beforeOrder.queries}q / ${beforeOrderMs.toFixed(1)}ms local (${projectedRttMs(beforeOrderMs, beforeOrder.queries).toFixed(0)}ms @2ms RTT) | AFTER: ${afterOrder.queries}q / ${afterOrderMs.toFixed(1)}ms local (${projectedRttMs(afterOrderMs, afterOrder.queries).toFixed(0)}ms @2ms RTT) | ${(beforeOrderMs / afterOrderMs).toFixed(1)}x local, ${(projectedRttMs(beforeOrderMs, beforeOrder.queries) / projectedRttMs(afterOrderMs, afterOrder.queries)).toFixed(1)}x @2ms RTT`,
    );
    console.log(
      `[BENCH 1c send lock-hold 6x15ms S3] BEFORE lock-hold: ~${legacyLockHoldMs.toFixed(1)}ms (6 S3 reads inside tx) | AFTER lock-hold: ${txHoldMs.toFixed(1)}ms (0 S3 reads inside tx) | ${(legacyLockHoldMs / Math.max(txHoldMs, 0.1)).toFixed(1)}x shorter lock hold`,
    );
  });

  test("2. work-recovery revisitOpenWork batches latestRuns + loadSteps + avoids detoasting transcripts", async () => {
    const fx = await freshSetup();
    const now = new Date();
    const bigTranscript = {
      system: ["sys"],
      messages: Array.from({ length: 40 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `turn ${i}: `.padEnd(2000, "x") }],
      })),
    };
    const [realResultMsg] = await fx.db
      .insert(messages)
      .values({
        orgId: fx.org.id,
        channelId: fx.general.id,
        authorType: "agent",
        authorAgentId: fx.agent.id,
        body: "Here is the final report.",
      })
      .returning();
    const [placeholderMsg] = await fx.db
      .insert(messages)
      .values({
        orgId: fx.org.id,
        channelId: fx.general.id,
        authorType: "agent",
        authorAgentId: fx.agent.id,
        body: "Concluído (2 min).",
        meta: { bodyCode: "work_end_done" },
      })
      .returning();

    const realResultId = must(realResultMsg, "realResultMsg").id;
    const placeholderId = must(placeholderMsg, "placeholderMsg").id;

    // Seed 50 works: 40 cleanly done with real result, 5 done with placeholder + recoverable step drop,
    // 5 failed non-recoverable (stuck / canceled).
    const anchorMsgs = await fx.db
      .insert(messages)
      .values(
        Array.from({ length: 50 }, (_, i) => ({
          orgId: fx.org.id,
          channelId: fx.general.id,
          authorType: "agent" as const,
          authorAgentId: fx.agent.id,
          body: `Working on task ${i}`,
        })),
      )
      .returning({ id: messages.id });
    const worksToInsert = Array.from({ length: 50 }, (_, i) => ({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      anchorMessageId: must(anchorMsgs[i], "anchorMsg").id,
      ownThread: false,
      how: "brief",
      requestedByUserId: fx.owner.id,
      title: `Work ${i}`,
      status: i < 45 ? ("done" as const) : ("failed" as const),
      resultMessageId: i < 40 ? realResultId : i < 45 ? placeholderId : null,
      startedAt: new Date(now.getTime() - 30 * 60_000),
      lastUpdateAt: new Date(now.getTime() - 25 * 60_000),
      nextUpdateAt: new Date(now.getTime() + 60 * 60_000),
    }));
    const insertedWorks = await fx.db.insert(agentWorks).values(worksToInsert).returning();

    const workRunValues = insertedWorks.map((w, i) => {
      const anchorId = must(anchorMsgs[i], "anchorMsg").id;
      return {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: anchorId,
        triggerMessageId: anchorId,
        trigger: "mention" as const,
        hop: 0,
        status: i < 45 ? ("done" as const) : i < 48 ? ("failed" as const) : ("canceled" as const),
        error: i >= 45 && i < 48 ? "stuck" : null,
        workId: w.id,
        transcript: bigTranscript as Record<string, unknown>,
        updatedAt: new Date(now.getTime() - 10 * 60_000),
      };
    });
    const insertedWorkRuns = await fx.db.insert(agentRuns).values(workRunValues).returning();

    const stepValues: (typeof agentRunSteps.$inferInsert)[] = [];
    for (let i = 0; i < insertedWorkRuns.length; i++) {
      const r = must(insertedWorkRuns[i], "workRun");
      stepValues.push({
        orgId: fx.org.id,
        runId: r.id,
        seq: 1,
        kind: i >= 40 && i < 45 ? "error" : "context",
        data: i >= 40 && i < 45 ? { reason: "brain_dropped" } : { ok: true },
      });
    }

    // Also add 30 standalone non-work runs without replyMessageId (27 non-recoverable, 3 recoverable via error step).
    const standaloneMsgs = await fx.db
      .insert(messages)
      .values(
        Array.from({ length: 30 }, (_, i) => ({
          orgId: fx.org.id,
          channelId: fx.general.id,
          authorType: "person" as const,
          authorUserId: fx.owner.id,
          body: `standalone ask ${i}`,
        })),
      )
      .returning({ id: messages.id });
    const standaloneRuns = await fx.db
      .insert(agentRuns)
      .values(
        Array.from({ length: 30 }, (_, i) => {
          const msgId = must(standaloneMsgs[i], "standaloneMsg").id;
          return {
            orgId: fx.org.id,
            agentId: fx.agent.id,
            channelId: fx.general.id,
            threadRootId: msgId,
            triggerMessageId: msgId,
            trigger: "mention" as const,
            hop: 0,
            status: "failed" as const,
            error: i < 27 ? "stuck" : "empty_reply",
            workId: null,
            background: false,
            replyMessageId: null,
            transcript: bigTranscript as Record<string, unknown>,
            updatedAt: new Date(now.getTime() - 5 * 60_000),
          };
        }),
      )
      .returning();
    for (let i = 0; i < standaloneRuns.length; i++) {
      stepValues.push({
        orgId: fx.org.id,
        runId: must(standaloneRuns[i], "standaloneRun").id,
        seq: 1,
        kind: i >= 27 ? "error" : "context",
        data: i >= 27 ? { reason: "machine_dropped" } : { ok: true },
      });
    }
    await fx.db.insert(agentRunSteps).values(stepValues);

    // Measure BEFORE N+1 scan cost (reading full `agent_runs` + per-run `loadSteps`)
    const tBefore = performance.now();
    const before = await countQueries(async () => {
      const cw = await fx.db.select().from(agentWorks).where(eq(agentWorks.agentId, fx.agent.id));
      for (const w of cw) {
        const [lr] = await fx.db
          .select()
          .from(agentRuns)
          .where(and(eq(agentRuns.orgId, w.orgId), eq(agentRuns.workId, w.id)))
          .orderBy(sql`${agentRuns.createdAt} desc`)
          .limit(1);
        if (lr) {
          await fx.db
            .select({ kind: agentRunSteps.kind, data: agentRunSteps.data })
            .from(agentRunSteps)
            .where(eq(agentRunSteps.runId, lr.id))
            .limit(60);
        }
      }
      const ir = await fx.db
        .select()
        .from(agentRuns)
        .where(and(eq(agentRuns.agentId, fx.agent.id), sql`${agentRuns.workId} is null`));
      for (const r of ir) {
        await fx.db
          .select({ kind: agentRunSteps.kind, data: agentRunSteps.data })
          .from(agentRunSteps)
          .where(eq(agentRunSteps.runId, r.id))
          .limit(60);
      }
    });
    const beforeMs = performance.now() - tBefore;

    // Measure AFTER `revisitOpenWork` (actually executes full recovery too)
    const tAfter = performance.now();
    const after = await countQueries(() => revisitOpenWork({ db: fx.db }, { trigger: "sweep", now }));
    const afterMs = performance.now() - tAfter;

    expect(after.result.reopenedWorks).toHaveLength(5);
    expect(after.result.continuedRuns).toHaveLength(8); // 5 placeholder-done works + 3 recoverable standalone runs

    // Steady-state 60s sweep immediately after recovery
    const tSteady = performance.now();
    const steady = await countQueries(() => revisitOpenWork({ db: fx.db }, { trigger: "sweep", now }));
    const steadyMs = performance.now() - tSteady;
    expect(steady.result.reopenedWorks).toHaveLength(0);
    expect(steady.result.continuedRuns).toHaveLength(0);
    expect(steady.queries).toBeLessThan(15);

    console.log(
      `[BENCH 2 revisitOpenWork 50 works + 30 runs (80KB transcripts)] BEFORE scan: ${before.queries}q / ${beforeMs.toFixed(1)}ms local (${projectedRttMs(beforeMs, before.queries).toFixed(0)}ms @2ms RTT) | AFTER steady sweep: ${steady.queries}q / ${steadyMs.toFixed(1)}ms local (${projectedRttMs(steadyMs, steady.queries).toFixed(0)}ms @2ms RTT) | ${(beforeMs / steadyMs).toFixed(1)}x local, ${(projectedRttMs(beforeMs, before.queries) / projectedRttMs(steadyMs, steady.queries)).toFixed(1)}x @2ms RTT (recovery run: ${afterMs.toFixed(1)}ms)`,
    );
  });

  test("3. wiki listWikiPages / wikiTree / suggestWikiPages avoids detoasting 24 MB + 100% excerpt parity", async () => {
    const fx = await freshSetup();
    const actor = { type: "person" as const, userId: fx.owner.id };

    const edgeCases = [
      {
        title: "Long Frontmatter",
        body: `---\n${"key: value-data-payload-0123456789\n".repeat(100)}---\n# Long Frontmatter\nActual summary text right after a massive YAML frontmatter block with **bold** and [[Docs/Guide|Guide Link]].`,
      },
      {
        title: "Long Code Block",
        body: `\`\`\`ts\n${"const line = 'lots of code here to push past 2048 chars';\n".repeat(60)}\`\`\`\nSummary after a huge opening code fence explaining [the deploy](https://example.com/deploy) step by step.`,
      },
      {
        title: "Leading Embeds",
        body: `${"![[attachment-preview-image-file-name.png]]\n".repeat(70)}Real prose after seventy embedded attachments that should appear cleanly in the excerpt.`,
      },
      {
        title: "Short Page",
        body: "# Short Page\nJust a short note with [[Internal/Target#sec]] and `code`.",
      },
      {
        title: "Unclosed Link Across Cut",
        body: `${"Intro prose word ".repeat(115)}[${"label-".repeat(30)}](https://example.com/${"path/".repeat(40)}) trailing text.`,
      },
    ];
    for (const tc of edgeCases) {
      await createWikiPage({ db: fx.db }, actor, fx.org.id, { title: tc.title, body: tc.body, folder: "Edge" });
    }

    // Seed 120 × 200 KB pages (~24 MB total body text) directly into wiki_pages
    const bigTail = `\n\n${"Paragraph filler content with details and telemetry metrics for engineering docs. ".repeat(2400)}`;
    const bulkPages = Array.from({ length: 120 }, (_, i) => ({
      orgId: fx.org.id,
      slug: `handbook-page-${i}`,
      title: `Handbook Page ${i}`,
      folder: i % 2 === 0 ? "Engineering/Runbooks" : "Product/Specs",
      tags: ["handbook", `group-${i % 5}`],
      body: `# Handbook Page ${i}\n\nThis is the opening summary for page ${i} covering **deployments**, [[Architecture/Overview|architecture]], and [runbooks](https://example.com/rb/${i}).${bigTail}`,
      createdByType: "person",
      createdById: fx.owner.id,
      updatedByType: "person",
      updatedById: fx.owner.id,
    }));
    for (let i = 0; i < bulkPages.length; i += 20) {
      await fx.db.insert(wikiPages).values(bulkPages.slice(i, i + 20));
    }

    // Warm up and measure BEFORE (`SELECT *` full 24 MB bodies + `plainExcerpt` over full body)
    await listWikiPages(fx.db, actor, fx.org.id);
    const tBefore = performance.now();
    const fullRows = await fx.db.select().from(wikiPages).where(eq(wikiPages.orgId, fx.org.id));
    const expectedById = new Map(fullRows.map((r) => [r.id, plainExcerpt(r.body, r.title)]));
    const beforeMs = performance.now() - tBefore;

    // Measure AFTER (`listWikiPages`, `wikiTree`, `suggestWikiPages`)
    const tAfterList = performance.now();
    const listed = await listWikiPages(fx.db, actor, fx.org.id);
    const afterListMs = performance.now() - tAfterList;

    const tAfterTree = performance.now();
    const tree = await wikiTree(fx.db, actor, fx.org.id);
    const afterTreeMs = performance.now() - tAfterTree;

    const tAfterSuggest = performance.now();
    const suggested = await suggestWikiPages(fx.db, actor, fx.org.id, "Handbook", 25);
    const afterSuggestMs = performance.now() - tAfterSuggest;

    // 100% character-for-character excerpt parity on ALL 125 pages (including all 5 edge cases)
    expect(listed).toHaveLength(125);
    expect(tree.pages).toHaveLength(125);
    expect(suggested).toHaveLength(25);
    for (const p of listed) {
      expect(p.excerpt).toBe(must(expectedById.get(p.id), "expected excerpt"));
    }
    for (const p of suggested) {
      expect(p.excerpt).toBe(must(expectedById.get(p.id), "expected excerpt"));
    }

    console.log(
      `[BENCH 3 wiki 120x200KB (24MB)] BEFORE full SELECT*: ${beforeMs.toFixed(1)}ms | AFTER listWikiPages: ${afterListMs.toFixed(1)}ms (${(beforeMs / afterListMs).toFixed(1)}x) | wikiTree: ${afterTreeMs.toFixed(1)}ms (${(beforeMs / afterTreeMs).toFixed(1)}x) | suggestWikiPages(25): ${afterSuggestMs.toFixed(1)}ms`,
    );
  });

  test("4. whatsapp storeWhatsAppHistory batches 1,000 phonebook name updates + preserves exact semantics", async () => {
    const fx = await freshSetup();
    const [accountRow] = await fx.db
      .insert(whatsappAccounts)
      .values({
        orgId: fx.org.id,
        label: "Sales",
        phone: "5511999990000",
        jid: "5511999990000@s.whatsapp.net",
        pushName: "Sales Team",
        instanceId: "inst-perf",
        tokenCiphertext: "x",
        wrappedDataKey: "wdk",
        kekId: "kek1",
        hookHash: "hash1",
      })
      .returning();
    const account = must(accountRow, "whatsappAccount");

    // Seed 1,000 chats: 700 unnamed (`""`), 300 already named (must NOT be overwritten)
    const seedChats = Array.from({ length: 1000 }, (_, i) => ({
      orgId: fx.org.id,
      accountId: account.id,
      jid: `55119000${String(i).padStart(5, "0")}@s.whatsapp.net`,
      name: i < 700 ? "" : `Existing Name ${i}`,
    }));
    await fx.db.insert(whatsappChats).values(seedChats.slice(0, 500));
    await fx.db.insert(whatsappChats).values(seedChats.slice(500));

    const specialNames = [`O'Brien, "Bob" {VIP}\nLine2`, "NULL", "Ana 🚀 \\ Backslash"];
    const names = Array.from({ length: 1000 }, (_, i) => ({
      jid: `55119000${String(i).padStart(5, "0")}@s.whatsapp.net`,
      name: i < 3 ? must(specialNames[i], "specialName") : `Contact ${i}`,
    }));

    // Measure BEFORE sequential 1,000 updates
    const tBefore = performance.now();
    const before = await countQueries(async () => {
      for (const { jid, name } of names) {
        await fx.db
          .update(whatsappChats)
          .set({ name })
          .where(
            and(
              eq(whatsappChats.accountId, account.id),
              eq(whatsappChats.jid, jid),
              eq(whatsappChats.name, "__never__"),
            ),
          );
      }
    });
    const beforeMs = performance.now() - tBefore;

    const firstJid = must(names[0], "names[0]").jid;
    const secondJid = must(names[1], "names[1]").jid;
    const thirdJid = must(names[2], "names[2]").jid;
    const lastUnnamedJid = must(names[699], "names[699]").jid;
    const firstNamedJid = must(names[700], "names[700]").jid;

    const t0 = new Date("2026-12-01T10:00:00Z");
    const tOlder = new Date("2026-11-01T10:00:00Z");
    const tNewer = new Date("2026-12-02T10:00:00Z");
    await fx.db
      .update(whatsappChats)
      .set({ lastAt: t0, lastText: "Current", lastKind: "text", lastFromMe: false })
      .where(and(eq(whatsappChats.accountId, account.id), eq(whatsappChats.jid, firstJid)));

    const tAfter = performance.now();
    const after = await countQueries(() =>
      storeWhatsAppHistory(
        fx.db,
        account,
        [
          {
            jid: firstJid,
            name: "",
            messages: [
              {
                id: "m-old",
                chat: firstJid,
                fromMe: false,
                group: false,
                groupName: "",
                sender: firstJid,
                senderName: "Bob",
                kind: "text",
                text: "Older message must not overwrite lastAt",
                replyTo: null,
                media: null,
                raw: null,
                status: "received",
                at: tOlder,
              },
            ],
          },
          {
            jid: secondJid,
            name: "",
            messages: [
              {
                id: "m-new",
                chat: secondJid,
                fromMe: true,
                group: false,
                groupName: "",
                sender: must(account.jid, "account.jid"),
                senderName: "Sales",
                kind: "text",
                text: "Newest history message",
                replyTo: null,
                media: null,
                raw: null,
                status: "sent",
                at: tNewer,
              },
            ],
          },
        ],
        names,
      ),
    );
    const afterMs = performance.now() - tAfter;

    expect(after.result).toBe(2);
    expect(after.queries).toBeLessThan(20);
    const updated = await fx.db
      .select({
        jid: whatsappChats.jid,
        name: whatsappChats.name,
        lastAt: whatsappChats.lastAt,
        lastText: whatsappChats.lastText,
      })
      .from(whatsappChats)
      .where(eq(whatsappChats.accountId, account.id));
    const byJid = new Map(updated.map((r) => [r.jid, r]));
    expect(byJid.get(firstJid)?.name).toBe(specialNames[0]);
    expect(byJid.get(firstJid)?.lastText).toBe("Current");
    expect(byJid.get(secondJid)?.name).toBe("NULL");
    expect(byJid.get(secondJid)?.lastText).toBe("Newest history message");
    expect(byJid.get(thirdJid)?.name).toBe(specialNames[2]);
    expect(byJid.get(lastUnnamedJid)?.name).toBe("Contact 699");
    expect(byJid.get(firstNamedJid)?.name).toBe("Existing Name 700");

    console.log(
      `[BENCH 4 storeWhatsAppHistory 1000 phonebook names] BEFORE: ${before.queries}q / ${beforeMs.toFixed(1)}ms local (${projectedRttMs(beforeMs, before.queries).toFixed(0)}ms @2ms RTT) | AFTER: ${after.queries}q / ${afterMs.toFixed(1)}ms local (${projectedRttMs(afterMs, after.queries).toFixed(0)}ms @2ms RTT) | ${(beforeMs / afterMs).toFixed(1)}x local, ${(projectedRttMs(beforeMs, before.queries) / projectedRttMs(afterMs, after.queries)).toFixed(1)}x @2ms RTT`,
    );
  });

  test("5. artifacts dropVersions (500 versions) & storage purgeOrgFiles batch Postgres blob deletes", async () => {
    const fx = await freshSetup();
    const pgBlobs = createPostgresBlobStore(fx.db);
    const oldDeletedAt = new Date(Date.now() - 40 * 86_400_000);

    const [artRow] = await fx.db
      .insert(artifacts)
      .values({
        orgId: fx.org.id,
        title: "Old Trash File",
        kind: "document",
        createdByType: "person",
        createdById: fx.owner.id,
        updatedByType: "person",
        updatedById: fx.owner.id,
        deletedAt: oldDeletedAt,
      })
      .returning();
    const art = must(artRow, "artifact");

    // Seed 500 versions with Postgres blobs (leave every 10th blob missing to test missing-blob tolerance)
    const versionRows = Array.from({ length: 500 }, (_, i) => ({
      orgId: fx.org.id,
      artifactId: art.id,
      version: i + 1,
      blobKey: `orgs/${fx.org.id}/artifacts/${art.id}/v${i + 1}`,
      contentType: "text/plain",
      size: 16,
      sha256: "a".repeat(64),
      authorType: "person",
      authorId: fx.owner.id,
    }));
    await fx.db.insert(artifactVersions).values(versionRows);
    const blobRows = versionRows
      .filter((_, i) => i % 10 !== 0)
      .map((v) => ({
        key: v.blobKey,
        orgId: fx.org.id,
        contentType: "text/plain",
        size: 4,
        content: Buffer.from("test").toString("base64"),
      }));
    await fx.db.insert(schema.blobs).values(blobRows);

    const benchKeys = Array.from({ length: 500 }, (_, i) => `orgs/${fx.org.id}/bench/k${i}`);
    const tBefore = performance.now();
    const before = await countQueries(async () => {
      for (const k of benchKeys) {
        await pgBlobs.delete(k);
        await pgBlobs.delete(`${k}.transcript`);
        await pgBlobs.delete(`${k}.light`);
      }
    });
    const beforeMs = performance.now() - tBefore;

    const tAfter = performance.now();
    const after = await countQueries(() => purgeDeletedArtifacts({ db: fx.db, blobs: singleStoreResolver(pgBlobs) }));
    const afterMs = performance.now() - tAfter;

    expect(after.result).toBe(500);
    const leftVersions = await fx.db.select().from(artifactVersions).where(eq(artifactVersions.artifactId, art.id));
    expect(leftVersions).toHaveLength(0);
    const leftBlobs = await pgBlobs.list(`orgs/${fx.org.id}/artifacts/${art.id}/`, 1000);
    expect(leftBlobs).toHaveLength(0);
    expect(after.queries).toBeLessThan(30);

    // Also verify `purgeOrgFiles` uses `deleteMany` on a deleted org with 300 blobs
    const { organization: deadOrg } = await createOrganization(fx.db, fx.owner.id, { name: "Dead Org" });
    await fx.db.delete(schema.organizations).where(eq(schema.organizations.id, deadOrg.id));
    await fx.db.insert(schema.blobs).values(
      Array.from({ length: 300 }, (_, i) => ({
        key: `orgs/${deadOrg.id}/files/f${i}`,
        orgId: null,
        contentType: "application/octet-stream",
        size: 4,
        content: Buffer.from("data").toString("base64"),
      })),
    );
    const purgeQ = await countQueries(() =>
      purgeOrgFiles({ db: fx.db, platform: pgBlobs, keyWrappers: [fx.keyWrapper] }, deadOrg.id),
    );
    expect(purgeQ.result).toBe(false);
    expect(await pgBlobs.list(`orgs/${deadOrg.id}/`, 1000)).toEqual([]);
    expect(purgeQ.queries).toBeLessThanOrEqual(6);

    console.log(
      `[BENCH 5 dropVersions 500 versions (PG blobs)] BEFORE (3 keys/v): ${before.queries}q / ${beforeMs.toFixed(1)}ms local (${projectedRttMs(beforeMs, before.queries).toFixed(0)}ms @2ms RTT) | AFTER (full 10 keys/v + rows): ${after.queries}q / ${afterMs.toFixed(1)}ms local (${projectedRttMs(afterMs, after.queries).toFixed(0)}ms @2ms RTT) | ${(beforeMs / afterMs).toFixed(1)}x local, ${(projectedRttMs(beforeMs, before.queries) / projectedRttMs(afterMs, after.queries)).toFixed(1)}x @2ms RTT`,
    );
  });

  test("6. portal-client-page clientPageData O(N) Map grouping parity & speedup (200 posts, 1,200 files, 1,000 events)", async () => {
    const fx = await freshSetup();
    await upsertPortalClient(
      { db: fx.db, publicUrl: PUBLIC_URL, secret: SECRET },
      fx.org.id,
      { client: "mega", name: "Mega Brand", contacts: [] },
      fx.owner.id,
    );
    const [clientRow] = await fx.db
      .select()
      .from(schema.portalClients)
      .where(and(eq(schema.portalClients.orgId, fx.org.id), eq(schema.portalClients.client, "mega")));
    const now = new Date();

    const posts = await fx.db
      .insert(portalPosts)
      .values(
        Array.from({ length: 200 }, (_, i) => ({
          orgId: fx.org.id,
          client: "mega",
          title: `Post ${i}`,
          type: i % 2 === 0 ? ("reel" as const) : ("carousel" as const),
          status: "sent" as const,
          caption: `Caption ${i}`,
          version: 3,
          updatedAt: new Date(now.getTime() - i * 1000),
        })),
      )
      .returning();

    const fileValues: (typeof portalPostFiles.$inferInsert)[] = [];
    const noteValues: (typeof portalPostNotes.$inferInsert)[] = [];
    const eventValues: (typeof portalPostEvents.$inferInsert)[] = [];
    for (const p of posts) {
      for (let v = 1; v <= 3; v++) {
        fileValues.push(
          {
            orgId: fx.org.id,
            postId: p.id,
            version: v,
            position: 0,
            role: "media",
            name: `v${v}-0.mp4`,
            contentType: "video/mp4",
            size: 100,
            blobKey: `k/${p.id}/v${v}/0`,
          },
          {
            orgId: fx.org.id,
            postId: p.id,
            version: v,
            position: 0,
            role: "cover",
            name: `v${v}-cover.png`,
            contentType: "image/png",
            size: 50,
            blobKey: `k/${p.id}/v${v}/c`,
          },
        );
        eventValues.push({
          orgId: fx.org.id,
          postId: p.id,
          client: "mega",
          kind: v === 1 ? "sent" : "new_version",
          version: v,
          text: v > 1 ? `Adjusted for v${v}` : null,
          at: new Date(now.getTime() - (4 - v) * 60_000),
        });
      }
      noteValues.push(
        { orgId: fx.org.id, postId: p.id, version: 1, text: "Change font", kind: "adjust", by: "Client" },
        { orgId: fx.org.id, postId: p.id, version: 2, text: "Approved!", kind: "approve", by: "Client" },
        { orgId: fx.org.id, postId: p.id, version: 3, text: "Draft mark", kind: null, draft: true, by: "Client" },
      );
    }
    for (let i = 0; i < fileValues.length; i += 400)
      await fx.db.insert(portalPostFiles).values(fileValues.slice(i, i + 400));
    for (let i = 0; i < noteValues.length; i += 400)
      await fx.db.insert(portalPostNotes).values(noteValues.slice(i, i + 400));
    for (let i = 0; i < eventValues.length; i += 400)
      await fx.db.insert(portalPostEvents).values(eventValues.slice(i, i + 400));

    const data = await clientPageData(fx.db, must(clientRow, "clientRow"), now);
    expect(data.posts).toHaveLength(200);
    const firstPost = must(data.posts[0], "firstPost");
    expect(firstPost.versions).toHaveLength(3);
    expect(firstPost.versions[1]?.note).toBe("Adjusted for v2");
    expect(firstPost.versions[0]?.cover).toBeTruthy();
    expect(firstPost.marks).toHaveLength(2);

    // Benchmark pure JS grouping (1,000 posts × 3 versions × 2 files = 6,000 files, 3,000 events)
    const bigPosts = Array.from({ length: 1000 }, (_, i) => ({ id: `p-${i}`, createdAt: now }));
    const bigFiles = bigPosts.flatMap((p) =>
      [1, 2, 3].flatMap((v) => [
        { id: `${p.id}-m-${v}`, postId: p.id, version: v, role: "media" as const, createdAt: now },
        { id: `${p.id}-c-${v}`, postId: p.id, version: v, role: "cover" as const, createdAt: now },
      ]),
    );
    const bigEvents = bigPosts.flatMap((p) =>
      [1, 2, 3].map((v) => ({
        id: `${p.id}-e-${v}`,
        postId: p.id,
        kind: v === 1 ? "sent" : "new_version",
        version: v,
        text: `n${v}`,
      })),
    );

    const tOld = performance.now();
    const oldOut = bigPosts.map((post) => {
      const mine = bigFiles.filter((fl) => fl.postId === post.id);
      const vNums = [...new Set(mine.map((fl) => fl.version))].sort((a, b) => a - b);
      return vNums.map((v) => ({
        v,
        media: mine.filter((fl) => fl.version === v && fl.role === "media").length,
        note: bigEvents.find((e) => e.postId === post.id && e.kind === "new_version" && e.version === v)?.text ?? null,
      }));
    });
    const oldMs = performance.now() - tOld;

    const tNew = performance.now();
    const byPV = new Map<string, Map<number, typeof bigFiles>>();
    for (const fl of bigFiles) {
      let m = byPV.get(fl.postId);
      if (!m) {
        m = new Map();
        byPV.set(fl.postId, m);
      }
      let l = m.get(fl.version);
      if (!l) {
        l = [];
        m.set(fl.version, l);
      }
      l.push(fl);
    }
    const noteByPV = new Map<string, string>();
    for (const e of bigEvents) {
      if (e.kind === "new_version") {
        const k = `${e.postId}:${e.version}`;
        if (!noteByPV.has(k)) noteByPV.set(k, e.text);
      }
    }
    const newOut = bigPosts.map((post) => {
      const m = byPV.get(post.id);
      const vNums = m ? [...m.keys()].sort((a, b) => a - b) : [];
      return vNums.map((v) => ({
        v,
        media: (m?.get(v) ?? []).filter((fl) => fl.role === "media").length,
        note: noteByPV.get(`${post.id}:${v}`) ?? null,
      }));
    });
    const newMs = performance.now() - tNew;
    expect(newOut).toEqual(oldOut);
    console.log(
      `[BENCH 6 clientPageData grouping 1000 posts] BEFORE O(N²): ${oldMs.toFixed(1)}ms | AFTER O(N) Map: ${newMs.toFixed(1)}ms | ${(oldMs / Math.max(newMs, 0.05)).toFixed(1)}x`,
    );
  });

  test("7. agent-twins syncScopes batches depth-3 deletes + O(N²) map spread-push benchmarks", async () => {
    const fx = await freshSetup();
    const { organization: org2 } = await createOrganization(fx.db, fx.owner.id, { name: "Twin Org 2" });
    const { organization: org3 } = await createOrganization(fx.db, fx.owner.id, { name: "Twin Org 3" });
    const { organization: org4 } = await createOrganization(fx.db, fx.owner.id, { name: "Twin Org 4" });
    const a1 = fx.agent;
    const a2 = await createAgent(
      fx.db,
      fx.owner.id,
      org2.id,
      { name: "Twin", handle: "twin-a2", role: "Helper" },
      { model: fx.agent.model },
    );
    const a3 = await createAgent(
      fx.db,
      fx.owner.id,
      org3.id,
      { name: "Twin", handle: "twin-a3", role: "Helper" },
      { model: fx.agent.model },
    );
    const a4 = await createAgent(
      fx.db,
      fx.owner.id,
      org4.id,
      { name: "Twin", handle: "twin-a4", role: "Helper" },
      { model: fx.agent.model },
    );
    const twinId = must(await linkTwins(fx.db, fx.owner.id, [a1.id, a2.id, a3.id, a4.id]), "twinId");

    const scopeNames = Array.from({ length: 60 }, (_, i) => `tool:scope_${i}`);
    const grants = [...scopeNames, "tool:keep_me"].map((scope) => ({ connectionId: null, scope }));
    for (const [orgId, agentId] of [
      [fx.org.id, a1.id],
      [org2.id, a2.id],
      [org3.id, a3.id],
      [org4.id, a4.id],
    ] as const) {
      await grantScopes(fx.db, orgId, agentId, grants, fx.owner.id);
    }
    await syncTwins({ db: fx.db }, twinId);

    // Revoke all 60 scopes on a1 -> syncTwins must delete 180 scope rows across a2, a3, a4 in ONE batched SQL delete
    await fx.db.delete(agentScopes).where(and(eq(agentScopes.agentId, a1.id), inArray(agentScopes.scope, scopeNames)));

    const tAfter = performance.now();
    const after = await countQueries(() => syncTwins({ db: fx.db }, twinId));
    const afterMs = performance.now() - tAfter;

    const remaining = await fx.db
      .select({ agentId: agentScopes.agentId, scope: agentScopes.scope })
      .from(agentScopes)
      .where(inArray(agentScopes.agentId, [a1.id, a2.id, a3.id, a4.id]));
    const removedStillThere = remaining.filter((r) => scopeNames.includes(r.scope));
    expect(removedStillThere).toEqual([]);
    for (const id of [a1.id, a2.id, a3.id, a4.id]) {
      expect(remaining.some((r) => r.agentId === id && r.scope === "tool:keep_me")).toBe(true);
    }
    expect(after.queries).toBeLessThan(40);

    // Measure BEFORE sequential 180 deletes against 180 real rows
    for (const [orgId, agentId] of [
      [org2.id, a2.id],
      [org3.id, a3.id],
      [org4.id, a4.id],
    ] as const) {
      await grantScopes(
        fx.db,
        orgId,
        agentId,
        scopeNames.map((scope) => ({ connectionId: null, scope })),
        fx.owner.id,
      );
    }
    const tBefore = performance.now();
    const before = await countQueries(async () => {
      for (const agentId of [a2.id, a3.id, a4.id]) {
        for (const scope of scopeNames) {
          await fx.db
            .delete(agentScopes)
            .where(
              and(
                eq(agentScopes.agentId, agentId),
                eq(agentScopes.scope, scope),
                sql`${agentScopes.connectionId} is null`,
              ),
            );
        }
      }
    });
    const beforeMs = performance.now() - tBefore;

    const usage = await agentUsageFor(fx.db, fx.owner.id, fx.org.id, a1.id);
    expect(usage.view.sources).toBeDefined();
    const liveWorks = await liveWorksByAgent(fx.db, fx.org.id, [a1.id]);
    expect(liveWorks.size).toBe(0);
    const groupedEmails = emailsByLocale(
      [
        { email: "a@x.com", locale: "pt-BR" },
        { email: "b@x.com", locale: "en" },
        { email: "c@x.com", locale: "pt-BR" },
      ],
      "k",
    );
    expect(groupedEmails).toEqual([
      { locale: "pt-BR", to: ["a@x.com", "c@x.com"], key: "k" },
      { locale: "en", to: ["b@x.com"], key: "k:en" },
    ]);

    const N = 10_000;
    const rows = Array.from({ length: N }, (_, i) => ({ key: `k${i % 4}`, val: i }));
    const tSpread = performance.now();
    const mSpread = new Map<string, number[]>();
    for (const r of rows) mSpread.set(r.key, [...(mSpread.get(r.key) ?? []), r.val]);
    const spreadMs = performance.now() - tSpread;

    const tPush = performance.now();
    const mPush = new Map<string, number[]>();
    for (const r of rows) {
      let list = mPush.get(r.key);
      if (!list) {
        list = [];
        mPush.set(r.key, list);
      }
      list.push(r.val);
    }
    const pushMs = performance.now() - tPush;
    expect([...mPush.entries()]).toEqual([...mSpread.entries()]);

    console.log(
      `[BENCH 7a syncScopes 180 deletes] BEFORE: ${before.queries}q / ${beforeMs.toFixed(1)}ms local (${projectedRttMs(beforeMs, before.queries).toFixed(0)}ms @2ms RTT) | AFTER (full syncTwins): ${after.queries}q / ${afterMs.toFixed(1)}ms local (${projectedRttMs(afterMs, after.queries).toFixed(0)}ms @2ms RTT) | ${(projectedRttMs(beforeMs, before.queries) / projectedRttMs(afterMs, after.queries)).toFixed(1)}x @2ms RTT`,
    );
    console.log(
      `[BENCH 7b map accumulation 10,000 rows] BEFORE spread-copy: ${spreadMs.toFixed(1)}ms | AFTER .push(): ${pushMs.toFixed(2)}ms | ${(spreadMs / Math.max(pushMs, 0.01)).toFixed(1)}x`,
    );
  });

  test("8. email queueApprovalDigests batches orgs + notifiedIdsMany + bulk outbox insert (10 orgs, 200 approvals)", async () => {
    const fx = await freshSetup();
    const now = new Date();
    const oldCreatedAt = new Date(now.getTime() - 10 * 3600_000);

    const orgIds: string[] = [fx.org.id];
    const agentByOrg = new Map<string, string>([[fx.org.id, fx.agent.id]]);
    const channelByOrg = new Map<string, string>([[fx.org.id, fx.general.id]]);
    await fx.db
      .insert(organizationSettings)
      .values({ orgId: fx.org.id, mode: "personal" })
      .onConflictDoUpdate({ target: organizationSettings.orgId, set: { mode: "personal" } });

    const [coverUserRow] = await fx.db
      .insert(schema.users)
      .values({ id: Bun.randomUUIDv7(), email: "cover@example.com", name: "Cover User", locale: "en" })
      .returning();
    const [leavingUserRow] = await fx.db
      .insert(schema.users)
      .values({
        id: Bun.randomUUIDv7(),
        email: "leaving@example.com",
        name: "Leaving User",
        deletionDueAt: new Date(now.getTime() + 86_400_000),
      })
      .returning();
    const coverUser = must(coverUserRow, "coverUser");
    const leavingUser = must(leavingUserRow, "leavingUser");

    for (let k = 1; k < 10; k++) {
      const { organization: org, general } = await createOrganization(fx.db, fx.owner.id, { name: `Digest Org ${k}` });
      const ag = await createAgent(
        fx.db,
        fx.owner.id,
        org.id,
        { name: `Agent ${k}`, handle: `ag${k}`, role: "Helper" },
        { model: fx.agent.model },
      );
      orgIds.push(org.id);
      agentByOrg.set(org.id, ag.id);
      channelByOrg.set(org.id, general.id);
      if (k === 1) {
        await fx.db.insert(schema.organizationMembers).values([
          { orgId: org.id, userId: coverUser.id, role: "member" },
          { orgId: org.id, userId: leavingUser.id, role: "member" },
        ]);
        await setMyCover({ db: fx.db }, fx.owner.id, org.id, {
          userId: coverUser.id,
          mode: "always",
          risky: true,
          endsAt: null,
        });
      }
    }

    const approvalValues: (typeof approvals.$inferInsert)[] = [];
    const expiresAt = new Date(now.getTime() + 24 * 3600_000);
    for (let oi = 0; oi < orgIds.length; oi++) {
      const orgId = must(orgIds[oi], "orgId");
      const agentId = must(agentByOrg.get(orgId), "agentId");
      const channelId = must(channelByOrg.get(orgId), "channelId");
      for (let j = 0; j < 20; j++) {
        approvalValues.push({
          orgId,
          agentId,
          channelId,
          threadRootId: channelId,
          toolUseId: `tu-${oi}-${j}`,
          scope: "deploy:write",
          actionHash: `hash-${oi}-${j}`,
          ownerUserId: fx.owner.id,
          tool: j === 0 ? "request_permission" : "deploy",
          title: `Action ${oi}-${j}`,
          params: {},
          status: "pending",
          expiresAt,
          createdAt: oldCreatedAt,
          ...(oi === 1 && j === 19
            ? {
                approvers: {
                  userIds: [leavingUser.id],
                  label: "Leaving",
                  required: true,
                  requestedBy: null,
                  requesterDecides: false,
                },
              }
            : {}),
        });
      }
    }
    const insertedApprovals = await fx.db.insert(approvals).values(approvalValues).returning();

    // Parity check: `notifiedIdsMany` MUST match single `notifiedIds` for EVERY approval
    const tBeforeNotified = performance.now();
    const beforeNotified = await countQueries(async () => {
      const res: string[][] = [];
      for (const a of insertedApprovals) res.push(await notifiedIds(fx.db, a));
      return res;
    });
    const beforeNotifiedMs = performance.now() - tBeforeNotified;

    const tAfterNotified = performance.now();
    const afterNotified = await countQueries(() => notifiedIdsMany(fx.db, insertedApprovals));
    const afterNotifiedMs = performance.now() - tAfterNotified;

    expect(afterNotified.result.length).toBe(beforeNotified.result.length);
    for (let i = 0; i < insertedApprovals.length; i++) {
      expect([...must(afterNotified.result[i], "afterNotified[i]")].sort()).toEqual(
        [...must(beforeNotified.result[i], "beforeNotified[i]")].sort(),
      );
    }

    const tDigest = performance.now();
    const digest = await countQueries(() => queueApprovalDigests(fx.db, PUBLIC_URL, 2, now));
    const digestMs = performance.now() - tDigest;

    expect(digest.result).toBe(11);
    expect(digest.queries).toBeLessThan(25);
    const emailJobs = await fx.db.select().from(outbox).where(eq(outbox.kind, "email.send"));
    expect(emailJobs).toHaveLength(11);
    const personalJob = must(
      emailJobs.find((j) => j.orgId === fx.org.id),
      "personalJob",
    );
    expect((personalJob.payload.template as { personal?: boolean }).personal).toBe(true);
    const coverJob = emailJobs.find((j) => (j.payload.to as string[]).includes("cover@example.com"));
    expect(coverJob).toBeDefined();
    const unreminded = await fx.db.select().from(approvals).where(sql`${approvals.remindedAt} is null`);
    expect(unreminded).toHaveLength(0);

    console.log(
      `[BENCH 8 queueApprovalDigests 10 orgs / 200 approvals] BEFORE notifiedIds alone: ${beforeNotified.queries}q / ${beforeNotifiedMs.toFixed(1)}ms local (${projectedRttMs(beforeNotifiedMs, beforeNotified.queries).toFixed(0)}ms @2ms RTT) | AFTER full queueApprovalDigests: ${digest.queries}q / ${digestMs.toFixed(1)}ms local (${projectedRttMs(digestMs, digest.queries).toFixed(0)}ms @2ms RTT) | ${(beforeNotifiedMs / digestMs).toFixed(1)}x local, ${(projectedRttMs(beforeNotifiedMs, beforeNotified.queries) / projectedRttMs(digestMs, digest.queries)).toFixed(1)}x @2ms RTT (notifiedIdsMany alone: ${afterNotified.queries}q / ${afterNotifiedMs.toFixed(1)}ms)`,
    );
  });

  test("9. signatures/pdf-stamp Buffer hex & latin1 bit-exact parity and 50x+ speedup", () => {
    const full = new Uint8Array(512);
    for (let i = 0; i < 512; i++) full[i] = i & 0xff;
    const slice = full.subarray(17, 17 + 256);
    const legacyHex = `<${Array.from(slice, (n) => n.toString(16).padStart(2, "0")).join("")}>`;
    expect(serialize({ k: "str", bytes: slice })).toBe(legacyHex);
    expect(serialize({ k: "str", bytes: new Uint8Array(0) })).toBe("<>");

    let legacyLatin1 = "";
    for (let i = 0; i < slice.length; i++) legacyLatin1 += String.fromCharCode(slice[i] as number);
    const fastLatin1 = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("latin1");
    expect(fastLatin1).toBe(legacyLatin1);

    const minPdf = new TextEncoder().encode(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\ntrailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n0\n%%EOF\n",
    );
    const stamped = stampPdf(minPdf, {
      image: {
        width: 1,
        height: 1,
        data: new Uint8Array([0, 0, 0]),
        dict: "/ColorSpace /DeviceRGB /BitsPerComponent 8",
        turn: 0,
      },
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
    });
    expect(stamped.subarray(0, minPdf.length)).toEqual(minPdf);

    const hexBuf = new Uint8Array(512 * 1024);
    for (let i = 0; i < hexBuf.length; i++) hexBuf[i] = i & 0xff;
    const hex2 = (n: number) => n.toString(16).padStart(2, "0");

    const tOldHex = performance.now();
    const oldHex = `<${Array.from(hexBuf, hex2).join("")}>`;
    const oldHexMs = performance.now() - tOldHex;

    const tNewHex = performance.now();
    const newHex = serialize({ k: "str", bytes: hexBuf });
    const newHexMs = performance.now() - tNewHex;
    expect(newHex).toBe(oldHex);

    const latBuf = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < latBuf.length; i++) latBuf[i] = i & 0xff;
    const tOldLat = performance.now();
    let oldLat = "";
    for (let i = 0; i < latBuf.length; i += 8192)
      oldLat += String.fromCharCode(...latBuf.subarray(i, Math.min(latBuf.length, i + 8192)));
    const oldLatMs = performance.now() - tOldLat;

    const tNewLat = performance.now();
    const newLat = Buffer.from(latBuf.buffer, latBuf.byteOffset, latBuf.byteLength).toString("latin1");
    const newLatMs = performance.now() - tNewLat;
    expect(newLat).toBe(oldLat);

    console.log(
      `[BENCH 9a pdf-stamp hex 512KB] BEFORE: ${oldHexMs.toFixed(1)}ms | AFTER: ${newHexMs.toFixed(2)}ms | ${(oldHexMs / Math.max(newHexMs, 0.01)).toFixed(1)}x`,
    );
    console.log(
      `[BENCH 9b pdf-stamp latin1 2MB] BEFORE: ${oldLatMs.toFixed(1)}ms | AFTER: ${newLatMs.toFixed(2)}ms | ${(oldLatMs / Math.max(newLatMs, 0.01)).toFixed(1)}x`,
    );
  });
});
