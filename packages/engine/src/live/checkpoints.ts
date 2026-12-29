import { createHash } from "node:crypto";
import { and, desc, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import { serverText } from "@dougbot/i18n";
import * as Y from "yjs";
import {
  type ArtifactActor,
  type ArtifactAuthor,
  type ArtifactDeps,
  insertVersion,
  isLiveArtifactKind,
} from "../artifacts";
import { ConflictError } from "../errors";
import { personLocale } from "../requester";
import { LIVE_SNAPSHOT_TYPE, liveExcerpt } from "./preview";
import { docOf, type LiveDocMeta, type LiveDocRow, liveDocMeta, loadStored } from "./store";

/**
 * Versions of a live file are checkpoints (ADR 0196 §7): the whole Yjs state as one blob
 * (`application/vnd.agentes.live`), written through `insertVersion` like any version, so the history, `?version=n`,
 * storage accounting, the trash and every rule that reads a version's run keep working. They are written when the
 * file is made; when an agent's batch of changes lands (the first of each run at once, then at most once a minute per
 * agent and file); after five quiet minutes of changes, at most every 30 minutes while they go on; when someone saves
 * one with a name; and when one is restored. A snapshot equal to the latest version is never written again.
 */

export const LIVE_CHECKPOINTS = {
  /** An agent's batches: at most one version a minute per agent and file (its run's first always). */
  agentMs: 60_000,
  /** People's changes: a version once the file has been quiet this long. */
  quietMs: 5 * 60_000,
  /** ...or this long after the last version, when the changes never stop. */
  everyMs: 30 * 60_000,
};

const { artifacts, artifactVersions, liveDocs } = schema;

const sha256Hex = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

/** What a checkpoint is written with. */
export interface CheckpointOptions {
  /** Whose version it is; absent: whoever made the file's last change (else whoever last changed the file). */
  author?: ArtifactAuthor | null;
  /** The agent's run, for an agent's version (absent: the last change's, when the version is that agent's). */
  runId?: string | null;
  /** Its name (a version saved by hand, a restore). */
  note?: string | null;
  /**
   * Write it even when no change was stored since the last one (a version saved by hand, a restore). A snapshot equal
   * to the latest version is still never written twice.
   */
  force?: boolean;
  now?: Date;
  /** Live in-memory document already held by this process; reused when its `seq` still matches `live_docs.head_seq`. */
  hosted?: { doc: Y.Doc; seq: number; state?: Uint8Array };
}

/** The author of a version written without one: the last change's, else the file's last editor. */
function authorFor(
  options: CheckpointOptions,
  row: Pick<LiveDocMeta, "editedByType" | "editedById" | "editedRunId">,
  a: Pick<typeof artifacts.$inferSelect, "updatedByType" | "updatedById">,
) {
  if (options.author) {
    const runId = options.author.type === "agent" ? (options.runId ?? null) : null;
    return { author: options.author, runId };
  }
  if ((row.editedByType === "person" || row.editedByType === "agent") && row.editedById) {
    const runId = row.editedByType === "agent" ? (options.runId ?? row.editedRunId) : null;
    return { author: { type: row.editedByType, id: row.editedById } as ArtifactAuthor, runId };
  }
  return { author: { type: a.updatedByType, id: a.updatedById } as ArtifactAuthor, runId: null };
}

/** An author as `insertVersion` takes it: only its type, id and run are read. */
const actorOf = (author: ArtifactAuthor, runId: string | null, channelId: string | null): ArtifactActor =>
  author.type === "person"
    ? { type: "person", userId: author.id }
    : { type: "agent", agentId: author.id, channelId: channelId ?? "", runId };

/**
 * Writes a version of the live file as it is stored now (the caller stored what it held first), unless nothing
 * changed since the last one (`force` aside) or the snapshot equals the latest version. Its number, or null when none
 * was written (also for a file in the trash or gone). Two processes writing at once: the second looks again.
 */
export async function writeCheckpoint(
  deps: ArtifactDeps,
  orgId: string,
  fileId: string,
  options: CheckpointOptions = {},
): Promise<number | null> {
  const at = options.now ?? new Date();
  const readArtifact = async () => {
    const [a] = await deps.db
      .select({
        id: artifacts.id,
        kind: artifacts.kind,
        title: artifacts.title,
        channelId: artifacts.channelId,
        currentVersion: artifacts.currentVersion,
        updatedByType: artifacts.updatedByType,
        updatedById: artifacts.updatedById,
      })
      .from(artifacts)
      .where(and(eq(artifacts.id, fileId), eq(artifacts.orgId, orgId), isNull(artifacts.deletedAt)));
    return a && isLiveArtifactKind(a.kind) ? a : null;
  };
  for (let attempt = 0; ; attempt++) {
    let snap: {
      row: LiveDocMeta;
      seq: number;
      body: Uint8Array;
      excerpt: string;
      a: NonNullable<Awaited<ReturnType<typeof readArtifact>>>;
    } | null = null;
    let cachedArtifact: Awaited<ReturnType<typeof readArtifact>> = null;
    if (options.hosted) {
      let dirty = false;
      const onUpdate = () => {
        dirty = true;
      };
      options.hosted.doc.on("update", onUpdate);
      try {
        const meta = await liveDocMeta(deps.db, orgId, fileId);
        if (!meta) return null;
        if (!options.force && meta.headSeq <= meta.checkpointSeq) return null;
        cachedArtifact = await readArtifact();
        if (!cachedArtifact) return null;
        if (!dirty && meta.headSeq === options.hosted.seq) {
          snap = {
            row: meta,
            seq: meta.headSeq,
            body: options.hosted.state ?? Y.encodeStateAsUpdate(options.hosted.doc),
            excerpt: liveExcerpt(options.hosted.doc),
            a: cachedArtifact,
          };
        }
      } finally {
        options.hosted.doc.off("update", onUpdate);
      }
    }
    if (!snap) {
      const stored = await loadStored(deps.db, orgId, fileId);
      if (!stored) return null;
      if (!options.force && stored.row.headSeq <= stored.row.checkpointSeq) return null;
      const a = cachedArtifact ?? (await readArtifact());
      if (!a) return null;
      const doc = docOf(stored.state, stored.changes);
      try {
        snap = {
          row: stored.row,
          seq: stored.seq,
          body: Y.encodeStateAsUpdate(doc),
          excerpt: liveExcerpt(doc),
          a,
        };
      } finally {
        doc.destroy();
      }
    }
    const { row, seq, body, excerpt, a } = snap;
    // What this version covers: changes up to the head it was read at (a later checkpoint never moves it back).
    const mark = (tx: Executor) =>
      tx
        .update(liveDocs)
        .set({ checkpointAt: at, checkpointSeq: sql`greatest(${liveDocs.checkpointSeq}, ${seq})` })
        .where(eq(liveDocs.artifactId, fileId))
        .then(() => undefined);
    const [latest] = await deps.db
      .select({ sha256: artifactVersions.sha256 })
      .from(artifactVersions)
      .where(and(eq(artifactVersions.artifactId, fileId), eq(artifactVersions.version, a.currentVersion)));
    if (latest?.sha256 === sha256Hex(body)) {
      await mark(deps.db);
      return null;
    }
    const { author, runId } = authorFor(options, row, a);
    try {
      // `insertVersion` only reads `id`, `currentVersion` and `title` on `current` and writes the fresh `excerpt`.
      const { version } = await insertVersion(
        deps,
        actorOf(author, runId, a.channelId),
        orgId,
        a as typeof artifacts.$inferSelect,
        {
          stored: { body, contentType: LIVE_SNAPSHOT_TYPE },
          excerpt,
          note: options.note ?? null,
          inTx: mark,
        },
      );
      return version;
    } catch (error) {
      // Someone wrote a version meanwhile (`insertVersion`'s optimistic check): look again. Storage refusals go up.
      if (error instanceof ConflictError && error.code === "conflict" && attempt < 2) continue;
      throw error;
    }
  }
}

/**
 * Whether an agent's batch writes a version now (ADR 0196 §7): the first of its run in this file always (so the
 * hand-off cards and every rule that reads a version's run see the file), then at most once a `agentMs` per agent.
 */
export async function agentCheckpointDue(
  db: Executor,
  fileId: string,
  agentId: string,
  runId: string | null,
  now: Date,
): Promise<boolean> {
  const [last] = await db
    .select({ runId: artifactVersions.runId, createdAt: artifactVersions.createdAt })
    .from(artifactVersions)
    .where(
      and(
        eq(artifactVersions.artifactId, fileId),
        eq(artifactVersions.authorType, "agent"),
        eq(artifactVersions.authorId, agentId),
      ),
    )
    .orderBy(desc(artifactVersions.version))
    .limit(1);
  if (!last) return true;
  if ((last.runId ?? null) !== (runId ?? null)) return true;
  return now.getTime() - last.createdAt.getTime() >= LIVE_CHECKPOINTS.agentMs;
}

/**
 * What a quiet-spell check decides (job `live.checkpoint`): `write` a version now (quiet long enough, or none for
 * `everyMs`), `wait` until `at` (changes still coming), or `none` (nothing changed since the last version).
 */
export function idleDecision(
  row: Pick<LiveDocRow, "headSeq" | "checkpointSeq" | "editedAt" | "checkpointAt" | "createdAt">,
  now: Date,
): { kind: "none" } | { kind: "write" } | { kind: "wait"; at: Date } {
  if (row.headSeq <= row.checkpointSeq) return { kind: "none" };
  const edited = (row.editedAt ?? row.createdAt).getTime();
  const last = (row.checkpointAt ?? row.createdAt).getTime();
  const t = now.getTime();
  // A second of slack: the job is due five minutes after a change and may start a hair before.
  if (t - edited >= LIVE_CHECKPOINTS.quietMs - 1000 || t - last >= LIVE_CHECKPOINTS.everyMs) return { kind: "write" };
  return { kind: "wait", at: new Date(Math.min(edited + LIVE_CHECKPOINTS.quietMs, last + LIVE_CHECKPOINTS.everyMs)) };
}

/** The note of a version a restore writes, in the language of whoever restored it: "Restored version 3". */
export async function restoredNote(db: Executor, author: ArtifactAuthor, version: number) {
  const locale = await personLocale(db, author.type === "person" ? author.id : null);
  return serverText(locale, "live.defaults.restored", { version: String(version) });
}
