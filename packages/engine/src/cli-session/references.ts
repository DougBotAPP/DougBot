import { and, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";
import { type WikiRun, wikiPageRunVisibleSql } from "../wiki-links";

export type SessionReferences = NonNullable<schema.CliSessionDelivered["references"]>;

const SET_LOOKUP_THRESHOLD = 16;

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
  if (previous.rules.length > 0) {
    const currentRules = current?.rules;
    if (!currentRules?.length) return false;
    if (previous.rules.length > 2 && currentRules.length > SET_LOOKUP_THRESHOLD) {
      const ruleSet = new Set(currentRules);
      for (const id of previous.rules) {
        if (!ruleSet.has(id)) return false;
      }
    } else {
      for (const id of previous.rules) {
        if (!currentRules.includes(id)) return false;
      }
    }
  }
  if (previous.wiki.length === 0) return true;
  const currentWiki = current?.wiki;
  let missing: string[];
  if (!currentWiki?.length) {
    missing = previous.wiki;
  } else if (previous.wiki.length > 2 && currentWiki.length > SET_LOOKUP_THRESHOLD) {
    const wikiSet = new Set(currentWiki);
    missing = previous.wiki.filter((id) => !wikiSet.has(id));
  } else {
    missing = previous.wiki.filter((id) => !currentWiki.includes(id));
  }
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
