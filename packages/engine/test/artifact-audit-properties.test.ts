import { afterEach, expect, test } from "bun:test";
import { and, asc, eq, gt, schema } from "@dougbot/db";
import { auditChainHead, createFileArtifactsBatch, recordAudit, UPLOAD_BATCH_MAX, verifyAuditChain } from "../src";
import { type Fixture, setup } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

let f: Fixture;
afterEach(() => f?.close());

function upload(count: number, label: string) {
  return createFileArtifactsBatch(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    channelId: f.general.id,
    files: Array.from({ length: count }, (_, i) => ({
      name: `${label}-${i}.txt`,
      bytes: new TextEncoder().encode(label + i),
      contentType: "text/plain",
    })),
  });
}

async function checkUploads(previous: number, groups: { id: string }[][]) {
  const log = schema.auditLog;
  const rows = await f.db
    .select()
    .from(log)
    .where(and(eq(log.orgId, f.org.id), gt(log.seq, previous)))
    .orderBy(asc(log.seq));
  expect(rows).toHaveLength(groups.flat().length);
  for (const files of groups) {
    const start = rows.findIndex((r) => r.targetId === files[0]?.id);
    expect(start).toBeGreaterThanOrEqual(0);
    for (const [i, file] of files.entries()) {
      expect(rows[start + i]).toMatchObject({
        action: "artifact.created",
        targetId: file.id,
        actorType: "person",
        actorId: f.owner.id,
        seq: previous + start + i + 1,
      });
    }
  }
  expect(await verifyAuditChain(f.db, f.org.id)).toMatchObject({
    ok: true,
    headSeq: previous + rows.length,
    unchained: 0,
  });
}

test("9ccf130f2b 0e58e285f8: parallel uploads take disjoint consecutive audit positions for every batch size", async () => {
  f = await setup();
  const head = await auditChainHead(f.db, f.org.id);
  const groups = await Promise.allSettled(
    Array.from({ length: UPLOAD_BATCH_MAX }, (_, i) => upload(i + 1, `batch${i}`)),
  );
  for (const group of groups) if (group.status === "rejected") throw group.reason;
  await checkUploads(
    head?.seq ?? 0,
    groups.flatMap((g) => (g.status === "fulfilled" ? [g.value] : [])),
  );
}, 30_000);

// Wait for a real second connection inside the upload. A single-connection test cannot exercise this snapshot.
for (const count of [1, 2, UPLOAD_BATCH_MAX]) {
  for (const commit of [true, false]) {
    test.skipIf(!process.env.TEST_DATABASE_URL)(
      `0e58e285f8: ${count} files follow the previous writer's ${commit ? "commit" : "rollback"}`,
      async () => {
        f = await setup();
        const head = await auditChainHead(f.db, f.org.id);
        const rollback = new Error("cancel first change");
        let files: ReturnType<typeof upload> | undefined;
        await f.db
          .transaction(async (tx) => {
            await recordAudit(tx, {
              orgId: f.org.id,
              actor: { type: "person", id: f.owner.id },
              target: { type: "organization", id: f.org.id },
              action: "test.first",
            });
            files = upload(count, "waiting");
            await waitForWriter(tx);
            if (!commit) throw rollback;
          })
          .catch((e) => {
            if (e !== rollback) throw e;
          });
        if (!files) throw new Error("missing second writer");
        await checkUploads((head?.seq ?? 0) + Number(commit), [await files]);
      },
      20_000,
    );
  }
}
