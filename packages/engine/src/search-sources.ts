import type { SearchDocument, SearchKind } from "@dougbot/adapters";
import { and, type Database, eq, gt, type SQL, type schema } from "@dougbot/db";

/** Single jobs and reindex pages must apply the same document and visibility rules. */
export type DocumentBuilder = (db: Database, orgId: string, sourceId: string) => Promise<SearchDocument | null>;
type Pages = (db: Database, orgId: string, size: number) => AsyncIterable<SearchDocument[]>;
type List = (db: Database, orgId: string) => Promise<string[]>;
export const builders = new Map<SearchKind, DocumentBuilder>();
export const pages = new Map<SearchKind, Pages>();

export function registerDocumentBuilder(kind: SearchKind, builder: DocumentBuilder) {
  builders.set(kind, builder);
}

async function buildIds(db: Database, orgId: string, kind: SearchKind, ids: string[]) {
  const builder = builders.get(kind);
  const docs: SearchDocument[] = [];
  if (builder)
    for (const id of ids) {
      const doc = await builder(db, orgId, id);
      if (doc) docs.push(doc);
    }
  return docs;
}

/** Compatibility with modules that provide ids and their own single-document builder. */
export function registerReindexSource(kind: SearchKind, list: List) {
  pages.set(kind, async function* (db, orgId, size) {
    const ids = await list(db, orgId);
    for (let i = 0; i < ids.length; i += size) yield buildIds(db, orgId, kind, ids.slice(i, i + size));
  });
}

export function registerPagedSource<Row extends { id: string }>(
  kind: SearchKind,
  builder: DocumentBuilder,
  read: (db: Database, orgId: string, size: number, after?: Row) => Promise<Row[]>,
  doc: (row: Row) => SearchDocument | null,
) {
  registerDocumentBuilder(kind, builder);
  pages.set(kind, async function* (db, orgId, size) {
    let after: Row | undefined;
    for (;;) {
      const rows = await read(db, orgId, size, after);
      // A module replacing only the builder must still control the documents in a rebuild.
      yield builders.get(kind) === builder
        ? rows.flatMap((row) => doc(row) ?? [])
        : buildIds(
            db,
            orgId,
            kind,
            rows.map((row) => row.id),
          );
      if (rows.length < size) return;
      after = rows.at(-1);
    }
  });
}

type Source =
  | typeof schema.contextItems
  | typeof schema.artifacts
  | typeof schema.issues
  | typeof schema.teamActions
  | typeof schema.wikiPages;

/** Primary-key pages, with the same predicate as the single-source read. */
export function registerTable<T extends Source>(
  kind: SearchKind,
  table: T,
  fields: (row: T["$inferSelect"]) => Pick<SearchDocument, "channelIds" | "title" | "body" | "keywords"> | null,
  live?: SQL,
) {
  const source: Source = table;
  const read = (db: Database, orgId: string, limit: number, filter?: SQL) =>
    db
      .select()
      .from(source)
      .where(and(eq(source.orgId, orgId), live, filter))
      .orderBy(source.id)
      .limit(limit);
  const doc = (row: T["$inferSelect"]): SearchDocument | null => {
    const data = fields(row);
    return data && { orgId: row.orgId, kind, sourceId: row.id, createdAt: row.createdAt, ...data };
  };
  registerPagedSource<T["$inferSelect"]>(
    kind,
    async (db, orgId, id) => {
      const [row] = await read(db, orgId, 1, eq(table.id, id));
      return row ? doc(row) : null;
    },
    (db, orgId, size, after) => read(db, orgId, size, after ? gt(table.id, after.id) : undefined),
    doc,
  );
}
