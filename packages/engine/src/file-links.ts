import { and, type Executor, eq, inArray, schema } from "@dougbot/db";
import { fileLink } from "./message-links";

const HAS_GOOGLE_URL = /\.google\.com\//i;
/** An address on Google's file sites, up to what ends a link in Markdown or in plain words. */
const GOOGLE_FILE = /https?:\/\/(?:drive|docs|sheets|slides)\.google\.com\/[^\s<>()[\]"'`|\\*]*/gi;
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * An agent's words with each Google address built on one of this workspace's own file ids put right: the file's link
 * here (ADR 0157, addendum 2026-12-24). Google's ids are never uuids, so a real Google link never matches, and an id
 * that is no file of this workspace is left as written. Words with no such address cost no query.
 */
export async function withOwnFileLinks(db: Executor, orgId: string, text: string): Promise<string> {
  if (!HAS_GOOGLE_URL.test(text)) return text;
  const ids = (text.match(GOOGLE_FILE) ?? []).flatMap((url) => ID.exec(url)?.[0].toLowerCase() ?? []);
  if (ids.length === 0) return text;
  const rows = await db
    .select({ id: schema.artifacts.id })
    .from(schema.artifacts)
    .where(and(eq(schema.artifacts.orgId, orgId), inArray(schema.artifacts.id, [...new Set(ids)])));
  const ours = new Set(rows.map((r) => r.id));
  return text.replace(GOOGLE_FILE, (url) => {
    const id = ID.exec(url)?.[0].toLowerCase();
    if (!id || !ours.has(id)) return url;
    // What ends the sentence is not the link's.
    return `${fileLink(orgId, id)}${/[.,;:!?]+$/.exec(url)?.[0] ?? ""}`;
  });
}
