import { and, asc, type Database, desc, eq, gte, inArray, lt, rowsOf, schema, sql } from "@dougbot/db";
import { contentWords } from "./stopwords";

export type SearchKind = "message" | "context_item" | "issue" | "file" | "wiki" | "action";

export interface SearchDocument {
  orgId: string;
  kind: SearchKind;
  sourceId: string;
  /**
   * Visibility travels with the document (ADR 0017): a reader must see EVERY
   * channel listed (most restrictive of the sources). Empty = whole org.
   */
  channelIds: string[];
  title?: string;
  body: string;
  /** Words it is also found by, never shown (a memory's English key, ADR 0167): matched like its title. */
  keywords?: string;
  /** Optional vector (EMBEDDING_DIMENSIONS); without it the doc is full-text only. */
  embedding?: number[] | null;
  embeddingModel?: string | null;
  createdAt: Date;
}

export interface SearchQuery {
  text: string;
  /** Query vector, when an embedding provider is configured. */
  embedding?: number[] | null;
  /** The model that made `embedding`: only documents it embedded are compared, so a reindex half done never mixes two. */
  embeddingModel?: string;
  /** Channels the reader can see. Enforced by every implementation. */
  visibleChannelIds: string[];
  /** Scopes the reader sees on tasks' documents only: a DM's id here reaches its tasks, never its messages. */
  visibleIssueScopes?: string[];
  /** Files' documents the reader sees by their own id (`sourceId`), past their channels: shared with them (ADR 0157). */
  visibleFileScopes?: string[];
  kinds?: SearchKind[];
  limit?: number;
  /**
   * `all` (default): every word must match (websearch syntax). `any`: at least one word that says something (stopwords
   * left out), ranked by how dense the matches are in the document, with a match in its title first (retrieval).
   */
  match?: "all" | "any";
  /**
   * With `any`, for retrieval that must say nothing when nothing fits (a run's context): a full-text hit is kept only
   * when its matches' density (`ts_rank_cd` normalization 2|32) reaches this and it matches two of the words or one in
   * its title. Vector hits then only reorder those: alone they bring nothing.
   */
  minTextRank?: number;
  /** Vector hits farther than this cosine distance are dropped (default 0.75, i.e. similarity < 0.25). */
  maxDistance?: number;
  /** Only documents whose source was created at or after `after` and before `before` (ADR 0123). */
  after?: Date;
  before?: Date;
  /** Only message documents whose message passes every filter (ADR 0123). */
  messages?: MessageFilter;
  /**
   * `relevance` (default): text and vector ranks fused. `newest` / `oldest`: full-text matches by date, or every
   * document that passes the filters when there is no text (no text and `relevance` lists the newest).
   */
  sort?: "relevance" | "newest" | "oldest";
  /** The asker went away (the HTTP request closed): the search stops between its queries. */
  signal?: AbortSignal;
}

/** How long one search query may run before Postgres cancels it: a search that broad needs more specific words. */
export const SEARCH_TIMEOUT_MS = 15_000;

/** A search cancelled for taking longer than `SEARCH_TIMEOUT_MS`; the apps ask for more specific words. */
export class SearchTimeoutError extends Error {
  readonly code = "search.timeout";
  constructor() {
    super("The search took too long. Try more specific words.");
    this.name = "SearchTimeoutError";
  }
}

/** Postgres's `query_canceled` (57014), on the error or the driver's cause. */
export function isStatementTimeout(error: unknown): boolean {
  for (let e = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    if ((e as { code?: unknown }).code === "57014") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** What a message has (ADR 0123): a link in its text, a file, an image (an image file, a GIF or a sticker), a card. */
export type MessageHas = "link" | "file" | "image" | "card";
export const MESSAGE_HAS: readonly MessageHas[] = ["link", "file", "image", "card"];

/** Message filters (ADR 0123). Within `from` and within `mentions` any one matches; everything else must match. */
export interface MessageFilter {
  fromUserIds?: string[];
  fromAgentIds?: string[];
  authorType?: "person" | "agent";
  mentionsUserIds?: string[];
  mentionsAgentIds?: string[];
  has?: MessageHas[];
  pinned?: boolean;
}

export interface SearchHit {
  kind: SearchKind;
  sourceId: string;
  channelIds: string[];
  title: string;
  snippet: string;
  /** Fused rank score (higher is better); comparable only within one query. */
  score: number;
  createdAt: Date;
}

export interface SearchRerankQuery {
  /** Full-text candidates from a prior pass (typically <= 50) to rerank using their stored vectors. */
  candidates: SearchHit[];
  embedding: number[];
  embeddingModel?: string;
  maxDistance?: number;
  limit?: number;
  signal?: AbortSignal;
}

/** A search backend for one organization: Postgres (core) or Turbopuffer (Cloud). */
export interface SearchIndex {
  readonly backend: string;
  upsert(docs: SearchDocument[]): Promise<void>;
  delete(refs: { kind: SearchKind; sourceId: string }[]): Promise<void>;
  query(q: SearchQuery): Promise<SearchHit[]>;
  /**
   * Optional PK-scoped vector rerank over pre-fetched full-text candidates (used when `minTextRank` already narrowed
   * the candidate set, avoiding a duplicate FTS pass and an org-wide HNSW scan).
   */
  rerank?(q: SearchRerankQuery): Promise<SearchHit[]>;
}

/**
 * Picks the search backend per organization (ADR 0002). The core always answers
 * Postgres and knows nothing about plans; the Cloud billing module replaces
 * this resolver.
 */
export interface SearchIndexResolver {
  forOrg(orgId: string): Promise<SearchIndex>;
}

/** `meta` keys of the messages that carry a card (approvals, questions, proposals, mission and browser cards). */
const CARD_META_KEYS = [
  "approvalId",
  "questionId",
  "secretRequest",
  "actionCard",
  "browserHandoff",
  "missionPlan",
  "missionCommand",
  "missionDelivery",
  "missionReport",
  "longWork",
];

const uuids = (ids: string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/** The SQL condition on `messages m` for a filter, or null when it filters nothing. */
function messageConditions(f: MessageFilter) {
  const m = schema.messages;
  const parts = [];
  const from = [
    f.fromUserIds?.length ? sql`${m.authorUserId} = any(${sql`${`{${f.fromUserIds.join(",")}}`}::text[]`})` : null,
    f.fromAgentIds?.length ? sql`${m.authorAgentId} = any(${uuids(f.fromAgentIds)})` : null,
  ].filter((x) => x !== null);
  if (from.length) parts.push(sql`(${sql.join(from, sql` or `)})`);
  if (f.authorType) parts.push(sql`${m.authorType} = ${f.authorType}`);
  const mentions = [
    f.mentionsUserIds?.length
      ? sql`${m.mentionedUserIds} && ${sql`${`{${f.mentionsUserIds.join(",")}}`}::text[]`}`
      : null,
    f.mentionsAgentIds?.length ? sql`${m.mentionedAgentIds} && ${uuids(f.mentionsAgentIds)}` : null,
  ].filter((x) => x !== null);
  if (mentions.length) parts.push(sql`(${sql.join(mentions, sql` or `)})`);
  for (const has of new Set(f.has ?? [])) {
    if (has === "link") parts.push(sql`${m.body} ~* 'https?://'`);
    // A deleted file stays in `meta.artifacts` (only `artifacts.deleted_at` says it is gone). Polls, choice cards
    // and blocks ride in `meta.artifacts` too, and they are not files.
    if (has === "file") {
      const a = schema.artifacts;
      parts.push(sql`exists (select 1 from jsonb_path_query(${m.meta}, '$.artifacts[*].id') as f(id)
        where not exists (select 1 from ${a} where ${a.orgId} = ${m.orgId} and ${a.id}::text = f.id #>> '{}'
          and (${a.deletedAt} is not null or ${a.kind} in ('block', 'poll', 'choices'))))`);
    }
    if (has === "card") {
      const a = schema.artifacts;
      parts.push(sql`(jsonb_exists_any(${m.meta}, ${sql`${`{${CARD_META_KEYS.join(",")}}`}::text[]`}) or exists (
        select 1 from ${a} where ${a.orgId} = ${m.orgId} and ${a.deletedAt} is null and ${a.kind} in ('poll', 'choices')
          and ${a.id}::text in (select jsonb_path_query(${m.meta}, '$.artifacts[*].id') #>> '{}')))`);
    }
    if (has === "image") {
      const a = schema.artifacts;
      const v = schema.artifactVersions;
      parts.push(sql`(jsonb_path_exists(${m.meta}, '$.media.kind') or exists (
        select 1 from ${a} join ${v} on ${v.artifactId} = ${a.id} and ${v.version} = ${a.currentVersion}
        where ${a.orgId} = ${m.orgId} and ${a.deletedAt} is null and ${v.contentType} like 'image/%'
          and ${a.id}::text in (select jsonb_path_query(${m.meta}, '$.artifacts[*].id') #>> '{}')))`);
    }
  }
  if (f.pinned) {
    const p = schema.messagePins;
    parts.push(sql`exists (select 1 from ${p} where ${p.channelId} = ${m.channelId} and ${p.messageId} = ${m.id})`);
  }
  return parts.length ? sql.join(parts, sql` and `) : null;
}

/** Reciprocal-rank fusion constant: dampens the weight of top ranks. */
const RRF_K = 60;

/** How much of a document's body a hit shows. */
const SNIPPET_LENGTH = 300;

const vectorLiteral = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;

/**
 * `SET LOCAL` in its function form: read-only mode and statement timeout last the transaction only (Postgres and
 * PGlite alike), sent in one round trip. For HNSW scans, `hnsw.iterative_scan` and `hnsw.ef_search` are folded into
 * the same statement so one HNSW index holding every workspace's vectors reads past filtered rows without an extra RTT.
 */
const READ_ONLY_TIMEOUT = sql`select set_config('statement_timeout', ${`${SEARCH_TIMEOUT_MS}`}, true),
  set_config('transaction_read_only', 'on', true)`;
const READ_ONLY_TIMEOUT_ITERATIVE = sql`select set_config('statement_timeout', ${`${SEARCH_TIMEOUT_MS}`}, true),
  set_config('transaction_read_only', 'on', true),
  set_config('hnsw.iterative_scan', 'relaxed_order', true),
  set_config('hnsw.ef_search', '100', true)`;

/** Associates a Postgres `SearchHit` with its PK `id` and FTS rank without altering `SearchHit`'s public shape. */
const hitMeta = new WeakMap<SearchHit, { id: string; textRank: number }>();

type SearchTx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Hybrid search on Postgres (`search_documents`): full-text with
 * `websearch_to_tsquery('simple', …)` and, when vectors exist, cosine
 * distance with pgvector; the two rankings are fused with reciprocal-rank
 * fusion, plus a small recency bonus. Every query is scoped to the org and
 * filtered by visibility in SQL (`channel_ids <@ visible`).
 */
export function createPostgresSearchResolver(db: Database): SearchIndexResolver {
  const t = schema.searchDocuments;
  // What a hit shows, and no more: a bare `select()` also brings each row's vector (1,024 numbers to parse) and its
  // tsv. The sorted reads take the body whole: Postgres would compute `left(body, 300)` before the sort, for every
  // match and not only the rows kept, which is slower than sending the kept bodies.
  const shown = {
    id: t.id,
    kind: t.kind,
    sourceId: t.sourceId,
    channelIds: t.channelIds,
    title: t.title,
    body: t.body,
    sourceCreatedAt: t.sourceCreatedAt,
  };
  type ShownRow = Pick<typeof t.$inferSelect, keyof typeof shown>;
  type RawShownRow = {
    id: string;
    kind: string;
    source_id: string;
    channel_ids: string[];
    title: string;
    body: string;
    source_created_at: Date | string;
  };
  const mapShownRow = (r: RawShownRow): ShownRow => ({
    id: r.id,
    kind: r.kind,
    sourceId: r.source_id,
    channelIds: r.channel_ids,
    title: r.title,
    body: r.body,
    sourceCreatedAt: r.source_created_at instanceof Date ? r.source_created_at : new Date(r.source_created_at),
  });
  // Older pgvector (0.7 and before) has no iterative scans: its vector queries run without them.
  let iterative: Promise<boolean> | undefined;
  const iterativeScans = () =>
    (iterative ??= db
      .execute(sql`select string_to_array(extversion, '.')::int[] >= array[0, 8] as iterative
        from pg_extension where extname = 'vector'`)
      .then(
        (r) => rowsOf<{ iterative: boolean }>(r)[0]?.iterative === true,
        () => {
          iterative = undefined;
          return false;
        },
      ));
  /**
   * Runs one search read inside a single read-only transaction under `statement_timeout` (ADR 0167), combining
   * `statement_timeout`, `transaction_read_only`, and optional HNSW iterative-scan settings in one statement so hybrid
   * search holds only one pool connection and one transaction.
   */
  const bounded = <T>(signal: AbortSignal | undefined, run: (tx: SearchTx) => Promise<T>, useIterative = false) =>
    db
      .transaction(async (tx) => {
        signal?.throwIfAborted();
        await tx.execute(useIterative ? READ_ONLY_TIMEOUT_ITERATIVE : READ_ONLY_TIMEOUT);
        return run(tx);
      })
      .catch((e: unknown) => {
        throw isStatementTimeout(e) ? new SearchTimeoutError() : e;
      });
  return {
    async forOrg(orgId) {
      return {
        backend: "postgres",
        async upsert(docs) {
          if (docs.length === 0) return;
          for (const d of docs) {
            if (d.orgId !== orgId) throw new Error("document belongs to another organization");
          }
          const titleOf = (d: (typeof docs)[number]) =>
            d.keywords?.trim() ? `${(d.title ?? "").replace(/\n/g, " ")}\n${d.keywords.trim()}` : (d.title ?? "");
          // Non-message batches (artifacts, issues, wiki, context items) do not need the channel FOR SHARE lock,
          // so deduplicate by (kind, sourceId) and upsert in a single multi-row statement.
          if (docs.length > 1 && docs.every((d) => d.kind !== "message")) {
            const unique = new Map<string, (typeof docs)[number]>();
            for (const d of docs) unique.set(`${d.kind}\0${d.sourceId}`, d);
            const values = [...unique.values()].map(
              (d) =>
                sql`(${orgId}, ${d.kind}, ${d.sourceId}, ${uuids(d.channelIds)}, ${titleOf(d)}, ${d.body},
                  ${d.embedding ? sql.param(d.embedding, t.embedding) : null}, ${d.embedding ? (d.embeddingModel ?? null) : null},
                  ${d.createdAt.toISOString()}::timestamptz)`,
            );
            await db.execute(sql`insert into ${t}
              (org_id, kind, source_id, channel_ids, title, body, embedding, embedding_model, source_created_at)
              values ${sql.join(values, sql`, `)}
              on conflict (kind, source_id) do update set
                org_id = excluded.org_id, channel_ids = excluded.channel_ids, title = excluded.title,
                body = excluded.body, embedding = excluded.embedding, embedding_model = excluded.embedding_model,
                source_created_at = excluded.source_created_at, updated_at = now()`);
            return;
          }
          for (const d of docs) {
            // Keywords ride on the title's second line: indexed and ranked as the title, cut off every hit.
            const title = titleOf(d);
            // The channel may have been purged while the message was being embedded. FOR SHARE makes deletion
            // wait for this write (so its purge sees it), or rechecks deleted_at after a concurrent deletion.
            const messageChannel =
              d.kind === "message"
                ? sql`from ${schema.channels} c where c.org_id = ${orgId} and c.id = ${d.channelIds[0] ?? null}
                    and c.deleted_at is null for share`
                : sql``;
            await db.execute(sql`insert into ${t}
              (org_id, kind, source_id, channel_ids, title, body, embedding, embedding_model, source_created_at)
              select ${orgId}, ${d.kind}, ${d.sourceId}, ${uuids(d.channelIds)}, ${title}, ${d.body},
                ${d.embedding ? sql.param(d.embedding, t.embedding) : null}, ${d.embedding ? (d.embeddingModel ?? null) : null},
                ${d.createdAt.toISOString()}::timestamptz ${messageChannel}
              on conflict (kind, source_id) do update set
                org_id = excluded.org_id, channel_ids = excluded.channel_ids, title = excluded.title,
                body = excluded.body, embedding = excluded.embedding, embedding_model = excluded.embedding_model,
                source_created_at = excluded.source_created_at, updated_at = now()`);
          }
        },
        async delete(refs) {
          if (refs.length === 0) return;
          if (refs.length === 1) {
            const r = refs[0]!;
            await db.delete(t).where(and(eq(t.orgId, orgId), eq(t.kind, r.kind), eq(t.sourceId, r.sourceId)));
            return;
          }
          const byKind = new Map<string, string[]>();
          for (const r of refs) {
            let list = byKind.get(r.kind);
            if (!list) {
              list = [];
              byKind.set(r.kind, list);
            }
            list.push(r.sourceId);
          }
          for (const [kind, ids] of byKind) {
            await db.delete(t).where(and(eq(t.orgId, orgId), eq(t.kind, kind), inArray(t.sourceId, ids)));
          }
        },
        async query(q) {
          q.signal?.throwIfAborted();
          const limit = Math.min(q.limit ?? 20, 100);
          const text = q.text.trim();
          const filtered = Boolean(q.messages || q.after || q.before);
          if (!text && !q.embedding && !filtered) return [];
          const issues = q.visibleIssueScopes?.length
            ? [sql`(${t.kind} = 'issue' and ${t.channelIds} <@ ${uuids(q.visibleIssueScopes)})`]
            : [];
          const files = q.visibleFileScopes?.length
            ? [sql`(${t.kind} = 'file' and ${t.sourceId} = any(${uuids(q.visibleFileScopes)}))`]
            : [];
          const visible = sql`(${sql.join([sql`${t.channelIds} <@ ${uuids(q.visibleChannelIds)}`, ...issues, ...files], sql` or `)})`;
          const kinds = q.messages
            ? eq(t.kind, "message")
            : q.kinds && q.kinds.length > 0
              ? inArray(t.kind, q.kinds)
              : undefined;
          const m = schema.messages;
          const onMessage = q.messages ? messageConditions(q.messages) : null;
          const pins = schema.messagePins;
          const scope = and(
            eq(t.orgId, orgId),
            visible,
            kinds,
            q.after ? gte(t.sourceCreatedAt, q.after) : undefined,
            q.before ? lt(t.sourceCreatedAt, q.before) : undefined,
            // `messages` is partitioned on `created_at` (ADR 0009): bounding it prunes the probe to one partition.
            // The document's copy went through a JS Date, so it is the message's time cut to the millisecond.
            onMessage
              ? sql`exists (select 1 from ${m} where ${m.orgId} = ${t.orgId} and ${m.id} = ${t.sourceId}
                  and ${m.createdAt} >= ${t.sourceCreatedAt}
                  and ${m.createdAt} < ${t.sourceCreatedAt} + interval '1 millisecond' and ${onMessage})`
              : undefined,
            // Pins are few: the search starts from them instead of walking every message document.
            q.messages?.pinned
              ? sql`${t.sourceId} in (select ${pins.messageId} from ${pins}
                  where ${pins.channelId} = any(${uuids(q.visibleChannelIds)}) and ${pins.orgId} = ${orgId})`
              : undefined,
          );
          const anyWords = contentWords(text);
          const useAny = q.match === "any" && anyWords.length > 0;
          const tsQuery = useAny
            ? sql`to_tsquery('simple', ${anyWords.join(" | ")})`
            : sql`websearch_to_tsquery('simple', ${text})`;
          // Retrieval: matches per word of the document (a long one mentioning a word in passing doesn't outrank a
          // short one about it), doubled when the title has one. The title only multiplies: a common word in many
          // titles ("empresa") doesn't lift a page that barely mentions it.
          // Computed once per matched row inside a `LATERAL (... OFFSET 0)` fence so neither `ts_rank_cd` nor
          // `to_tsvector('simple', replace(title, '/', ' '))` runs twice (WHERE + ORDER BY), and empty titles skip
          // `to_tsvector` completely.
          const density = sql`ts_rank_cd(${t.tsv}, ${tsQuery}, 2|32)`;
          // "Pasta/Título" would parse as one path token: the slash goes, so the title's first word counts.
          const inTitle = sql`(${t.title} <> '' and to_tsvector('simple', replace(${t.title}, '/', ' ')) @@ ${tsQuery})`;
          const relevantOnLateral =
            useAny && q.minTextRank
              ? anyWords.length >= 2
                ? sql`(_r._density >= ${q.minTextRank} and (_r._in_title or (${sql.join(
                    anyWords.map((w) => sql`(${t.tsv} @@ to_tsquery('simple', ${w}))::int`),
                    sql` + `,
                  )}) >= 2))`
                : sql`(_r._density >= ${q.minTextRank} and _r._in_title)`
              : undefined;
          const toHit = (row: ShownRow, score: number, textRank?: number): SearchHit => {
            const hit: SearchHit = {
              kind: row.kind as SearchKind,
              sourceId: row.sourceId,
              channelIds: row.channelIds,
              title: row.title.split("\n")[0] ?? "",
              snippet: row.body.slice(0, SNIPPET_LENGTH),
              score,
              createdAt: row.sourceCreatedAt,
            };
            if (textRank !== undefined) hitMeta.set(hit, { id: row.id, textRank });
            return hit;
          };
          // By date: the full-text matches (or everything the filters let through), no vectors.
          if ((!text && !q.embedding) || (q.sort && q.sort !== "relevance")) {
            if (text && q.match === "any" && !useAny) return [];
            const rows = await bounded(q.signal, (tx) =>
              tx
                .select(shown)
                .from(t)
                .where(and(scope, text ? sql`${t.tsv} @@ ${tsQuery}` : undefined))
                .orderBy(q.sort === "oldest" ? asc(t.sourceCreatedAt) : desc(t.sourceCreatedAt))
                .limit(limit),
            );
            return rows.map((row) => toHit(row, 0));
          }

          const runText = async (tx: SearchTx): Promise<ShownRow[]> => {
            if (!text || (q.match === "any" && !useAny)) return [];
            if (!useAny) {
              return tx
                .select(shown)
                .from(t)
                .where(and(scope, sql`${t.tsv} @@ ${tsQuery}`))
                .orderBy(desc(sql`ts_rank_cd(${t.tsv}, ${tsQuery})`), desc(t.sourceCreatedAt))
                .limit(50);
            }
            const whereClause = and(scope, sql`${t.tsv} @@ ${tsQuery}`, relevantOnLateral);
            const rows = rowsOf<RawShownRow>(
              await tx.execute(sql`select ${t.id} as id, ${t.kind} as kind, ${t.sourceId} as source_id,
                  ${t.channelIds} as channel_ids, ${t.title} as title, ${t.body} as body,
                  ${t.sourceCreatedAt} as source_created_at
                from ${t}
                cross join lateral (
                  select ${density} as _density, ${inTitle} as _in_title
                  offset 0
                ) _r
                where ${whereClause}
                order by (_r._density * (1 + _r._in_title::int)) desc, ${t.sourceCreatedAt} desc
                limit 50`),
            );
            return rows.map(mapShownRow);
          };
          const runVector = async (tx: SearchTx): Promise<ShownRow[]> => {
            if (!q.embedding) return [];
            const vec = sql`${vectorLiteral(q.embedding)}::vector`;
            // pgvector's shape for a filtered search with a distance cut: the filters inside, the cut outside.
            // `+ 0`: Postgres 17+ would trust the relaxed scan's order and skip the sort.
            // Join the full columns inside the same statement so vector search takes 1 round trip instead of 2.
            const nearest = sql`select ${t.id} as id, ${t.kind} as kind, ${t.sourceId} as source_id,
                ${t.channelIds} as channel_ids, ${t.title} as title, left(${t.body}, ${SNIPPET_LENGTH}) as body,
                ${t.sourceCreatedAt} as source_created_at
              from ${t}
              join (
                select ${t.id} as id, ${t.embedding} <=> ${vec} as distance from ${t}
                where ${scope} and ${t.embedding} is not null
                  ${q.embeddingModel ? sql`and ${t.embeddingModel} = ${q.embeddingModel}` : sql``}
                order by distance limit 50
              ) n on n.id = ${t.id}
              where n.distance < ${q.maxDistance ?? 0.75}
              order by n.distance + 0`;
            const rows = rowsOf<RawShownRow>(await tx.execute(nearest));
            return rows.map(mapShownRow);
          };
          const rerankByPk = async (
            tx: SearchTx,
            candidateIds: string[],
            embedding: number[],
            embeddingModel: string | undefined,
            maxDistance: number,
          ): Promise<string[]> => {
            const vec = sql`${vectorLiteral(embedding)}::vector`;
            const rows = rowsOf<{ id: string }>(
              await tx.execute(sql`select ${t.id} as id
                from ${t}
                where ${t.orgId} = ${orgId}
                  and ${t.id} = any(${uuids(candidateIds)})
                  and ${t.embedding} is not null
                  ${embeddingModel ? sql`and ${t.embeddingModel} = ${embeddingModel}` : sql``}
                  and (${t.embedding} <=> ${vec}) < ${maxDistance}
                order by ${t.embedding} <=> ${vec}`),
            );
            return rows.map((r) => r.id);
          };

          const needsText = Boolean(text && (q.match !== "any" || useAny));
          const needsVector = Boolean(q.embedding);
          const ranks = new Map<string, { score: number; row: ShownRow; textRank?: number }>();
          const add = (rows: ShownRow[], recordTextRank = false) => {
            rows.forEach((row, i) => {
              const hit = ranks.get(row.id) ?? { score: 0, row };
              hit.score += 1 / (RRF_K + i + 1);
              if (recordTextRank) hit.textRank = i;
              ranks.set(row.id, hit);
            });
          };

          if (q.minTextRank) {
            // When `minTextRank` is set, vector matches only reorder full-text matches: run FTS first, then rerank
            // those <= 50 candidate IDs via direct PK lookup in the same read-only transaction (no HNSW scan).
            const { byText, vectorIds } = await bounded(q.signal, async (tx) => {
              const bt = await runText(tx);
              if (bt.length <= 1 || !q.embedding) return { byText: bt, vectorIds: [] as string[] };
              q.signal?.throwIfAborted();
              const ids = await rerankByPk(
                tx,
                bt.map((r) => r.id),
                q.embedding,
                q.embeddingModel,
                q.maxDistance ?? 0.75,
              );
              return { byText: bt, vectorIds: ids };
            });
            q.signal?.throwIfAborted();
            add(byText, true);
            vectorIds.forEach((id, i) => {
              const hit = ranks.get(id);
              if (hit) hit.score += 1 / (RRF_K + i + 1);
            });
          } else {
            // Single read-only transaction for full-text + vector so hybrid search holds 1 connection, not 2.
            const useIterative = needsVector ? await iterativeScans() : false;
            const { byText, byVector } = await bounded(
              q.signal,
              async (tx) => {
                const bt = needsText ? await runText(tx) : [];
                if (needsText && needsVector) q.signal?.throwIfAborted();
                const bv = needsVector ? await runVector(tx) : [];
                return { byText: bt, byVector: bv };
              },
              useIterative,
            );
            q.signal?.throwIfAborted();
            add(byText, true);
            add(byVector);
          }
          const now = Date.now();
          return [...ranks.values()]
            .map(({ score, row, textRank }) => {
              // Up to +10% for recent items (half-life ~30 days).
              const ageDays = (now - row.sourceCreatedAt.getTime()) / 86_400_000;
              return { score: score * (1 + 0.1 * 0.5 ** (ageDays / 30)), row, textRank };
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map(({ score, row, textRank }) => toHit(row, score, textRank));
        },
        async rerank(rq) {
          rq.signal?.throwIfAborted();
          const limit = Math.min(rq.limit ?? 20, 100);
          if (rq.candidates.length <= 1) return rq.candidates.slice(0, limit);
          const metas = rq.candidates.map((c) => hitMeta.get(c));
          const hasAllIds = metas.every((m): m is { id: string; textRank: number } => m !== undefined);
          const vec = sql`${vectorLiteral(rq.embedding)}::vector`;
          const maxDistance = rq.maxDistance ?? 0.75;
          const vectorRank = new Map<string, number>();
          if (hasAllIds) {
            const ids = metas.map((m) => m.id);
            const ordered = await bounded(rq.signal, async (tx) => {
              const rows = rowsOf<{ id: string }>(
                await tx.execute(sql`select ${t.id} as id
                  from ${t}
                  where ${t.orgId} = ${orgId}
                    and ${t.id} = any(${uuids(ids)})
                    and ${t.embedding} is not null
                    ${rq.embeddingModel ? sql`and ${t.embeddingModel} = ${rq.embeddingModel}` : sql``}
                    and (${t.embedding} <=> ${vec}) < ${maxDistance}
                  order by ${t.embedding} <=> ${vec}`),
              );
              return rows.map((r) => r.id);
            });
            for (const [i, id] of ordered.entries()) vectorRank.set(id, i);
          } else {
            const sourceIds = [...new Set(rq.candidates.map((c) => c.sourceId))];
            const ordered = await bounded(rq.signal, async (tx) => {
              const rows = rowsOf<{ kind: string; source_id: string }>(
                await tx.execute(sql`select ${t.kind} as kind, ${t.sourceId} as source_id
                  from ${t}
                  where ${t.orgId} = ${orgId}
                    and ${t.sourceId} = any(${uuids(sourceIds)})
                    and ${t.embedding} is not null
                    ${rq.embeddingModel ? sql`and ${t.embeddingModel} = ${rq.embeddingModel}` : sql``}
                    and (${t.embedding} <=> ${vec}) < ${maxDistance}
                  order by ${t.embedding} <=> ${vec}`),
              );
              return rows.map((r) => `${r.kind}\0${r.source_id}`);
            });
            const allowed = new Set(rq.candidates.map((c) => `${c.kind}\0${c.sourceId}`));
            let j = 0;
            for (const key of ordered) {
              if (allowed.has(key)) vectorRank.set(key, j++);
            }
          }
          rq.signal?.throwIfAborted();
          const now = Date.now();
          return rq.candidates
            .map((candidate, idx) => {
              const meta = metas[idx];
              const textRank = meta ? meta.textRank : idx;
              const vRank = vectorRank.get(meta ? meta.id : `${candidate.kind}\0${candidate.sourceId}`);
              let score = 1 / (RRF_K + textRank + 1);
              if (vRank !== undefined) score += 1 / (RRF_K + vRank + 1);
              const ageDays = (now - candidate.createdAt.getTime()) / 86_400_000;
              score *= 1 + 0.1 * 0.5 ** (ageDays / 30);
              const out: SearchHit = { ...candidate, score };
              if (meta) hitMeta.set(out, meta);
              return out;
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
        },
      };
    },
  };
}
