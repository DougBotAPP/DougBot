import { and, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";
import { type WikiRun, wikiPageRunVisibleSql } from "../wiki-links";

export type SessionReferences = NonNullable<schema.CliSessionDelivered["references"]>;

/**
 * An earlier request can leave a source in the CLI's history even after a compaction.
 * Current rules and retrieved pages have already passed this request's access checks.
 * For other pages, check visibility in one query without loading any page text.
 */
export async function mayKeepReferences(
  db: Executor,
  orgId: string,
  previous: SessionReferences,
  current: SessionReferences | undefined,
  reader: () => Promise<WikiRun | null>,
): Promise<boolean> {
  if (previous.rules.some((id) => !current?.rules.includes(id))) return false;
  const missing = previous.wiki.filter((id) => !current?.wiki.includes(id));
  if (!missing.length) return true;
  const actor = await reader();
  if (!actor) return false;
  const pages = schema.wikiPages;
  const stillVisible = await db
    .select({ id: pages.id })
    .from(pages)
    .where(
      and(eq(pages.orgId, orgId), isNull(pages.deletedAt), inArray(pages.id, missing), wikiPageRunVisibleSql(actor)),
    );
  return stillVisible.length === missing.length;
}
