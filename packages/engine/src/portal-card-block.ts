import { and, type Database, eq, schema } from "@dougbot/db";
import { afterSheetTag, sheetTag } from "@dougbot/ui/blocks/card-sheet";
import { classifyContentBlock, compileBlockForPortalCard, parseBlockSpec } from "@dougbot/ui/blocks/spec";
import { type ArtifactActor, type ArtifactDeps, getArtifact } from "./artifacts";
import { ValidationError } from "./errors";

/**
 * A live block of the conversation as a card in Gestão holds it (docs/adr/doug-0200-the-card-looks-like-the-chat.md):
 * the same text the block's own next-step panel writes, so the card is drawn as the conversation was whoever put it
 * there, and an agent never types the work again.
 */
export interface CardBlock {
  id: string;
  title: string;
  /** The work as the card's description takes it, without the tag. */
  text: string;
  /** The post's caption, never its translation. */
  caption: string;
}

/** A card's description takes this much. */
const CARD_DESCRIPTION_CHARS = 20_000;

/** The content block `id` as `actor` sees it now, with what people picked and edited in it; null when it is none. */
export async function cardBlockOf(
  deps: ArtifactDeps,
  db: Database,
  actor: ArtifactActor,
  orgId: string,
  id: string,
  locale: string,
): Promise<CardBlock | null> {
  const a = await getArtifact(deps, actor, orgId, id).catch(() => null);
  if (a?.kind !== "block" || a.content.kind !== "block" || !a.content.spec || a.content.app !== undefined) return null;
  try {
    const spec = parseBlockSpec(a.content.spec);
    if (!classifyContentBlock(spec, a.title).applicable) return null;
    const s = schema.blockStates;
    const [row] = await db
      .select({ state: s.state })
      .from(s)
      .where(and(eq(s.orgId, orgId), eq(s.artifactId, id), eq(s.version, a.shownVersion)));
    const made = compileBlockForPortalCard(spec, row?.state ?? {}, a.title, locale);
    return made.description ? { id, title: a.title, text: made.description, caption: made.caption } : null;
  } catch {
    // A block of an older shape still has its message: the card takes that.
    return null;
  }
}

/** The blocks a conversation's messages show (`meta.artifacts`), latest first, each once. */
export function shownArtifacts(rows: { meta: Record<string, unknown> | null }[]): string[] {
  const ids = rows.flatMap((row) => {
    const files = row.meta?.artifacts;
    return Array.isArray(files)
      ? files.flatMap((f: { id?: unknown }) => (typeof f?.id === "string" ? [f.id] : []))
      : [];
  });
  return [...new Set(ids)];
}

/**
 * A card's description with a block's work on it: the work, the tag it ends at, then the card's own words. Written
 * again, only the block's part changes: what a person wrote after the tag stays.
 */
export function describedByBlock(block: Pick<CardBlock, "id" | "text">, own: string): string {
  const text = [block.text, sheetTag(block.id), own.trim()].filter(Boolean).join("\n\n");
  // A cut here would silently erase existing notes or part of the work the tool reports as copied verbatim.
  if (text.length > CARD_DESCRIPTION_CHARS)
    throw new ValidationError(
      "The block and the card's notes exceed 20,000 characters. Shorten the text or use a separate card.",
    );
  return text;
}

/** What of a card's description is its own and not `block`'s: what follows the block's tag, or all of it with none. */
export function ownWords(description: string, blockId: string): string {
  return afterSheetTag(description, blockId) ?? description.trim();
}
