import { timingSafeEqual } from "node:crypto";
import { StorageError } from "@dougbot/adapters";
import { and, count, type Database, desc, eq, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { type ArtifactDeps, fileContentType, storedFileOfArtifact } from "./artifacts";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { rangePart } from "./byte-range";
import { scrollTestToken, sha256 } from "./crypto";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";

const { scrollTests, scrollTestAnswers } = schema;

/**
 * Scroll tests (docs/adr/doug-0191-scroll-test.md): a picture or a video of the conversation shown in a feed of plain
 * posts behind a link its maker makes by hand and shares by hand, to learn from real people whether they remember the
 * piece and what they read it as offering. The link opens only the piece and the caption the maker typed: never the
 * conversation, the file's name or `offer`. Results are the answers as given, counted, never estimated.
 */
export const SCROLL_TEST_LIMITS = {
  captionChars: 280,
  offerChars: 400,
  answerChars: 600,
  /** Live links one person keeps on one file: a new one past this asks to revoke an old one. */
  liveLinksPerFile: 10,
  /** Answers one link takes: a link that went far wider than friends stops taking more. */
  answersPerLink: 1000,
  /** A dwell past this is a tab left open, not a look. */
  dwellMs: 10 * 60_000,
} as const;

export type ScrollTestMedia = "image" | "video";
export type ScrollTestSeen = "yes" | "no" | "unsure";
export const SCROLL_TEST_SEEN: readonly ScrollTestSeen[] = ["yes", "no", "unsure"];

/** What a feed can show: a picture or a video, by its type. Null for anything else (a PDF, a document). */
export function scrollTestMediaOf(contentType: string): ScrollTestMedia | null {
  const type = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  // An SVG is a document that runs in a page, never a picture a stranger's browser opens from here.
  if (type === "image/svg+xml") return null;
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  return null;
}

/** The link's address for its token (`/f/<token>`). */
export function scrollTestUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/f/${token}`;
}

export interface ScrollTestSummary {
  answers: number;
  seen: Record<ScrollTestSeen, number>;
  /** Answers that wrote down something they remembered before seeing the piece again. */
  recalled: number;
  /** Answers that wrote what the piece offers (the rest said they didn't get it). */
  understood: number;
  /** The middle of the measured dwells, in ms; null when no browser measured one. */
  medianDwellMs: number | null;
  dwellMeasured: number;
}

export interface ScrollTestView {
  id: string;
  artifactId: string;
  artifactVersion: number;
  media: ScrollTestMedia;
  caption: string;
  offer: string;
  createdAt: string;
  revokedAt: string | null;
  /** The address to share: only while the link opens the feed. */
  url: string | null;
  summary: ScrollTestSummary;
}

export interface ScrollTestAnswerView {
  id: string;
  recall: string | null;
  seen: ScrollTestSeen;
  understood: string | null;
  dwellMs: number | null;
  createdAt: string;
}

type TestRow = typeof scrollTests.$inferSelect;

const clean = (value: string | null | undefined, max: number) =>
  (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** The counts of a set of answers, as they are: what each person said, added up. */
export function summarizeScrollAnswers(
  answers: Pick<ScrollTestAnswerView, "recall" | "seen" | "understood" | "dwellMs">[],
): ScrollTestSummary {
  const seen: Record<ScrollTestSeen, number> = { yes: 0, no: 0, unsure: 0 };
  let recalled = 0;
  let understood = 0;
  const dwells: number[] = [];
  for (const a of answers) {
    seen[a.seen] += 1;
    if (a.recall) recalled += 1;
    if (a.understood) understood += 1;
    if (a.dwellMs !== null) dwells.push(a.dwellMs);
  }
  dwells.sort((x, y) => x - y);
  const mid = Math.floor(dwells.length / 2);
  const medianDwellMs =
    dwells.length === 0
      ? null
      : dwells.length % 2
        ? (dwells[mid] ?? null)
        : Math.round(((dwells[mid - 1] ?? 0) + (dwells[mid] ?? 0)) / 2);
  return { answers: answers.length, seen, recalled, understood, medianDwellMs, dwellMeasured: dwells.length };
}

async function answersOf(db: Database, testId: string): Promise<ScrollTestAnswerView[]> {
  const rows = await db
    .select()
    .from(scrollTestAnswers)
    .where(eq(scrollTestAnswers.testId, testId))
    .orderBy(desc(scrollTestAnswers.createdAt))
    .limit(SCROLL_TEST_LIMITS.answersPerLink);
  return rows.map((r) => ({
    id: r.id,
    recall: r.recall,
    seen: (SCROLL_TEST_SEEN as readonly string[]).includes(r.seen) ? (r.seen as ScrollTestSeen) : "unsure",
    understood: r.understood,
    dwellMs: r.dwellMs,
    createdAt: r.createdAt.toISOString(),
  }));
}

const emptySummary = (): ScrollTestSummary => ({
  answers: 0,
  seen: { yes: 0, no: 0, unsure: 0 },
  recalled: 0,
  understood: 0,
  medianDwellMs: null,
  dwellMeasured: 0,
});

/** Aggregates answer summaries for multiple tests in one SQL pass without fetching answer bodies. */
async function summariesOf(db: Database, testIds: string[]): Promise<Map<string, ScrollTestSummary>> {
  const byTest = new Map<string, ScrollTestSummary>();
  if (testIds.length === 0) return byTest;
  const inIds = sql.join(
    testIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const aggRows = rowsOf<{
    test_id: string;
    answers: number;
    seen_yes: number;
    seen_no: number;
    seen_unsure: number;
    recalled: number;
    understood: number;
    dwell_measured: number;
    median_dwell_ms: number | null;
  }>(
    await db.execute(sql`
      with capped as (
        select test_id, seen, recall, understood, dwell_ms
        from (
          select test_id, seen, recall, understood, dwell_ms,
                 row_number() over (partition by test_id order by created_at desc) as rn
          from ${scrollTestAnswers}
          where test_id in (${inIds})
        ) s
        where rn <= ${SCROLL_TEST_LIMITS.answersPerLink}
      )
      select
        test_id,
        count(*)::int as answers,
        count(*) filter (where seen = 'yes')::int as seen_yes,
        count(*) filter (where seen = 'no')::int as seen_no,
        count(*) filter (where seen not in ('yes', 'no'))::int as seen_unsure,
        count(*) filter (where recall is not null and recall <> '')::int as recalled,
        count(*) filter (where understood is not null and understood <> '')::int as understood,
        count(dwell_ms)::int as dwell_measured,
        floor(percentile_cont(0.5) within group (order by dwell_ms) + 0.5)::int as median_dwell_ms
      from capped
      group by test_id
    `),
  );
  for (const r of aggRows) {
    byTest.set(r.test_id, {
      answers: Number(r.answers),
      seen: { yes: Number(r.seen_yes), no: Number(r.seen_no), unsure: Number(r.seen_unsure) },
      recalled: Number(r.recalled),
      understood: Number(r.understood),
      medianDwellMs: r.median_dwell_ms === null ? null : Number(r.median_dwell_ms),
      dwellMeasured: Number(r.dwell_measured),
    });
  }
  return byTest;
}

function viewOfSummary(row: TestRow, summary: ScrollTestSummary, secret: string, publicUrl: string): ScrollTestView {
  const token = scrollTestToken(secret, row.id);
  // The address is only worth showing while it would open the feed: the same test `scrollTestOfToken` makes.
  const live = !row.revokedAt && sha256(token) === row.tokenHash;
  return {
    id: row.id,
    artifactId: row.artifactId,
    artifactVersion: row.artifactVersion,
    media: row.media === "video" ? "video" : "image",
    caption: row.caption,
    offer: row.offer,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    url: live ? scrollTestUrl(publicUrl, token) : null,
    summary,
  };
}

function viewOf(row: TestRow, answers: ScrollTestAnswerView[], secret: string, publicUrl: string): ScrollTestView {
  return viewOfSummary(row, summarizeScrollAnswers(answers), secret, publicUrl);
}

interface MakerDeps {
  db: Database;
  blobs: ArtifactDeps["blobs"];
  secret: string;
  publicUrl: string;
}

/**
 * A new link for a picture or video the maker reads, at its current version. Made only by this explicit call (a
 * person's press in the app): no agent tool makes one, and nothing is sent to anyone.
 */
export async function createScrollTest(
  deps: MakerDeps,
  userId: string,
  orgId: string,
  artifactId: string,
  input: { caption?: string | null; offer: string },
): Promise<ScrollTestView> {
  const offer = clean(input.offer, SCROLL_TEST_LIMITS.offerChars);
  if (!offer) throw new ValidationError("Say what the piece should offer", "scroll_test.offer_required");
  const caption = clean(input.caption, SCROLL_TEST_LIMITS.captionChars);
  // Reading the file as the maker: one they can't open is not found, whatever its id.
  const file = await storedFileOfArtifact(deps, { type: "person", userId }, orgId, artifactId).catch(
    (error: unknown) => {
      if (error instanceof ValidationError) {
        throw new ValidationError("Only a picture or a video goes in a feed", "scroll_test.not_media");
      }
      throw error;
    },
  );
  const [version] = await deps.db
    .select({ contentType: schema.artifactVersions.contentType })
    .from(schema.artifactVersions)
    .where(and(eq(schema.artifactVersions.artifactId, artifactId), eq(schema.artifactVersions.version, file.version)));
  const media = scrollTestMediaOf(fileContentType(file.name, version?.contentType));
  if (!media) throw new ValidationError("Only a picture or a video goes in a feed", "scroll_test.not_media");
  const [live] = await deps.db
    .select({ n: count() })
    .from(scrollTests)
    .where(
      and(
        eq(scrollTests.orgId, orgId),
        eq(scrollTests.artifactId, artifactId),
        eq(scrollTests.createdBy, userId),
        isNull(scrollTests.revokedAt),
      ),
    );
  if ((live?.n ?? 0) >= SCROLL_TEST_LIMITS.liveLinksPerFile) {
    throw new ConflictError("Revoke an older link of this file first", "scroll_test.too_many", {
      limit: SCROLL_TEST_LIMITS.liveLinksPerFile,
    });
  }
  const id = Bun.randomUUIDv7();
  const token = scrollTestToken(deps.secret, id);
  const [row] = await deps.db
    .insert(scrollTests)
    .values({
      id,
      orgId,
      createdBy: userId,
      artifactId,
      artifactVersion: file.version,
      media,
      caption,
      offer,
      tokenHash: sha256(token),
    })
    .returning();
  if (!row) throw new Error("scroll test not stored");
  await recordAudit(deps.db, {
    orgId,
    ...actingFor(userId),
    action: "scroll_test.created",
    target: { type: "artifact", id: artifactId },
    details: { testId: id, version: file.version, media },
  });
  return viewOf(row, [], deps.secret, deps.publicUrl);
}

/** The maker's own links of a file, newest first, each with its counts. Nobody else's links are listed. */
export async function listScrollTests(
  deps: MakerDeps,
  userId: string,
  orgId: string,
  artifactId: string,
): Promise<ScrollTestView[]> {
  // Only a file the person still reads lists anything.
  await storedFileOfArtifact(deps, { type: "person", userId }, orgId, artifactId).catch((error: unknown) => {
    if (error instanceof ValidationError) return null;
    throw error;
  });
  const rows = await deps.db
    .select()
    .from(scrollTests)
    .where(and(eq(scrollTests.orgId, orgId), eq(scrollTests.artifactId, artifactId), eq(scrollTests.createdBy, userId)))
    .orderBy(desc(scrollTests.createdAt))
    .limit(50);
  if (rows.length === 0) return [];
  const byTest = await summariesOf(
    deps.db,
    rows.map((r) => r.id),
  );
  return rows.map((row) => viewOfSummary(row, byTest.get(row.id) ?? emptySummary(), deps.secret, deps.publicUrl));
}

async function ownTest(db: Database, userId: string, orgId: string, testId: string): Promise<TestRow> {
  if (!/^[0-9a-f-]{36}$/i.test(testId)) throw new NotFoundError("Scroll test not found");
  const [row] = await db
    .select()
    .from(scrollTests)
    .where(and(eq(scrollTests.id, testId), eq(scrollTests.orgId, orgId), eq(scrollTests.createdBy, userId)));
  if (!row) throw new NotFoundError("Scroll test not found");
  return row;
}

/** One link's results for its maker: the counts and every answer as written. */
export async function scrollTestResults(
  deps: MakerDeps,
  userId: string,
  orgId: string,
  testId: string,
): Promise<{ test: ScrollTestView; answers: ScrollTestAnswerView[] }> {
  const row = await ownTest(deps.db, userId, orgId, testId);
  const answers = await answersOf(deps.db, row.id);
  return { test: viewOf(row, answers, deps.secret, deps.publicUrl), answers };
}

/** The link stops opening anything, for good. Its answers stay for the maker. */
export async function revokeScrollTest(
  deps: MakerDeps,
  userId: string,
  orgId: string,
  testId: string,
): Promise<ScrollTestView> {
  const row = await ownTest(deps.db, userId, orgId, testId);
  const [updated] = row.revokedAt
    ? [row]
    : await deps.db
        .update(scrollTests)
        .set({ revokedAt: sql`now()` })
        .where(and(eq(scrollTests.id, row.id), isNull(scrollTests.revokedAt)))
        .returning();
  const current = updated ?? row;
  if (!row.revokedAt) {
    await recordAudit(deps.db, {
      orgId,
      ...actingFor(userId),
      action: "scroll_test.revoked",
      target: { type: "artifact", id: row.artifactId },
      details: { testId: row.id },
    });
  }
  const byTest = await summariesOf(deps.db, [row.id]);
  return viewOfSummary(current, byTest.get(row.id) ?? emptySummary(), deps.secret, deps.publicUrl);
}

/** The live test a link's token opens, or null: revoked, unknown or not this server's own. */
export async function scrollTestOfToken(db: Database, token: string, secret: string): Promise<TestRow | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const [row] = await db
    .select()
    .from(scrollTests)
    .where(and(eq(scrollTests.tokenHash, sha256(token)), isNull(scrollTests.revokedAt)));
  if (!row) return null;
  // The token is this test's own, derived from its id: a hash that matched anything else opens nothing.
  const expected = Buffer.from(scrollTestToken(secret, row.id));
  const given = Buffer.from(token);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return row;
}

/** The stored file of a test as its maker reads it now: a file they lost, or one in the trash, opens nothing. */
async function makersFile(deps: Pick<ArtifactDeps, "db" | "blobs">, test: TestRow) {
  try {
    return await storedFileOfArtifact(
      deps,
      { type: "person", userId: test.createdBy },
      test.orgId,
      test.artifactId,
      test.artifactVersion,
    );
  } catch (error) {
    // Gone, not a stored file any more, or a maker who left the workspace (or whose account is held): the link stops.
    if (error instanceof NotFoundError || error instanceof ValidationError || error instanceof ForbiddenError) {
      return null;
    }
    throw error;
  }
}

/** What a respondent's page draws: the piece's kind and the caption. Nothing else of the workspace. */
export async function scrollTestFeed(
  deps: Pick<ArtifactDeps, "db" | "blobs">,
  test: TestRow,
): Promise<{ media: ScrollTestMedia; caption: string; width: number | null; height: number | null } | null> {
  const file = await makersFile(deps, test);
  if (!file) return null;
  const [v] = await deps.db
    .select({ width: schema.artifactVersions.width, height: schema.artifactVersions.height })
    .from(schema.artifactVersions)
    .where(
      and(
        eq(schema.artifactVersions.artifactId, test.artifactId),
        eq(schema.artifactVersions.version, test.artifactVersion),
      ),
    );
  return {
    media: test.media === "video" ? "video" : "image",
    caption: test.caption,
    width: v?.width ?? null,
    height: v?.height ?? null,
  };
}

/** The piece's bytes, whole or the part a `Range` asks for. `"bad"`: a part past its end (416). */
export async function scrollTestFile(
  deps: Pick<ArtifactDeps, "db" | "blobs">,
  test: TestRow,
  range: string | undefined,
): Promise<
  | { body: Uint8Array; contentType: string; size: number; part: { start: number; end: number } | null }
  | { bad: true; size: number }
  | null
> {
  const file = await makersFile(deps, test);
  if (!file) return null;
  const [v] = await deps.db
    .select({ contentType: schema.artifactVersions.contentType })
    .from(schema.artifactVersions)
    .where(
      and(
        eq(schema.artifactVersions.artifactId, test.artifactId),
        eq(schema.artifactVersions.version, test.artifactVersion),
      ),
    );
  const contentType = fileContentType(file.name, v?.contentType);
  // What the feed serves is what the test was made of: a file whose type changed since serves nothing.
  if (scrollTestMediaOf(contentType) !== test.media) return null;
  const store = await deps.blobs.forConfig(test.orgId, file.storageConfigId);
  const part = rangePart(range, file.size);
  if (part === "bad") return { bad: true, size: file.size };
  if (part && store.getRange) {
    const read = await store.getRange(file.blobKey, part.start, part.end).catch((error: unknown) => {
      if (error instanceof StorageError && error.code === "range_not_satisfiable") return "bad" as const;
      throw error;
    });
    if (read === "bad") return { bad: true, size: file.size };
    if (!read) return null;
    return { body: read.body, contentType, size: read.total, part };
  }
  const whole = await store.get(file.blobKey);
  if (!whole) return null;
  if (part) return { body: whole.body.subarray(part.start, part.end + 1), contentType, size: whole.body.length, part };
  return { body: whole.body, contentType, size: whole.body.length, part: null };
}

/**
 * One respondent's answers, kept once per browser (`respondent`, a random id the page keeps): a second send from it
 * changes nothing. Words are kept as typed, trimmed and cut at `answerChars`.
 */
export async function answerScrollTest(
  db: Database,
  test: TestRow,
  input: {
    respondent: string;
    recall?: string | null;
    seen: ScrollTestSeen;
    understood?: string | null;
    dwellMs?: number | null;
  },
): Promise<{ stored: boolean }> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(input.respondent)) throw new ValidationError("respondent is not valid");
  if (!SCROLL_TEST_SEEN.includes(input.seen)) throw new ValidationError("seen is not valid");
  const [taken] = await db.select({ n: count() }).from(scrollTestAnswers).where(eq(scrollTestAnswers.testId, test.id));
  if ((taken?.n ?? 0) >= SCROLL_TEST_LIMITS.answersPerLink) {
    throw new ConflictError("This test takes no more answers", "scroll_test.full");
  }
  const dwell =
    typeof input.dwellMs === "number" && Number.isFinite(input.dwellMs) && input.dwellMs >= 0
      ? Math.min(Math.round(input.dwellMs), SCROLL_TEST_LIMITS.dwellMs)
      : null;
  const stored = await db
    .insert(scrollTestAnswers)
    .values({
      id: Bun.randomUUIDv7(),
      orgId: test.orgId,
      testId: test.id,
      respondent: input.respondent,
      recall: clean(input.recall, SCROLL_TEST_LIMITS.answerChars) || null,
      seen: input.seen,
      understood: clean(input.understood, SCROLL_TEST_LIMITS.answerChars) || null,
      dwellMs: dwell,
    })
    .onConflictDoNothing()
    .returning({ id: scrollTestAnswers.id });
  return { stored: stored.length > 0 };
}
