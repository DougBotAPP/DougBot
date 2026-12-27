import type { TableAlign } from "@dougbot/client/lib/markdown";
import { splitSection, wikiSlug } from "@dougbot/client/lib/wiki";
import { type Inline, parseInline } from "../chat/logic";
import { type DocRun, docBlocks } from "./logic";

const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();

/** Pre-indexed wiki page maps preserving the exact precedence of `resolveWikiLink` (title, folder/title, slug). */
export interface WikiLinkIndex<T extends { slug: string; title: string; folder: string }> {
  readonly byTitle: ReadonlyMap<string, T>;
  readonly byPath: ReadonlyMap<string, T>;
  readonly bySlug: ReadonlyMap<string, T>;
}

/** Builds O(1) lookup maps for wiki links in a single pass, keeping the first matching page per key. */
export function buildWikiLinkIndex<T extends { slug: string; title: string; folder: string }>(
  pages: readonly T[],
): WikiLinkIndex<T> {
  const byTitle = new Map<string, T>();
  const byPath = new Map<string, T>();
  const bySlug = new Map<string, T>();
  for (const page of pages) {
    const titleKey = fold(page.title);
    if (!byTitle.has(titleKey)) byTitle.set(titleKey, page);
    const pathKey = fold(page.folder ? `${page.folder}/${page.title}` : page.title);
    if (!byPath.has(pathKey)) byPath.set(pathKey, page);
    if (!bySlug.has(page.slug)) bySlug.set(page.slug, page);
  }
  return { byTitle, byPath, bySlug };
}

/** Resolves a `[[link]]` title in O(1) against a pre-built index, matching `resolveWikiLink` precedence. */
export function resolveWikiLinkIndexed<T extends { slug: string; title: string; folder: string }>(
  index: WikiLinkIndex<T>,
  title: string,
): T | undefined {
  const base = splitSection(title).title;
  const want = fold(base);
  return index.byTitle.get(want) ?? index.byPath.get(want) ?? index.bySlug.get(wikiSlug(base));
}

/** A wiki line run with inline Markdown spans pre-parsed once per document body. */
export type ParsedDocRun =
  | { kind: "text"; text: string; inline: Inline[] }
  | { kind: "link"; title: string; label: string };

/** A wiki document block with inline runs and table cells pre-parsed once per body. */
export type ParsedDocBlock =
  | { kind: "heading"; level: number; runs: ParsedDocRun[] }
  | { kind: "paragraph"; runs: ParsedDocRun[] }
  | { kind: "bullet"; runs: ParsedDocRun[]; ordinal: string | null }
  | { kind: "task"; runs: ParsedDocRun[]; done: boolean; line: number }
  | { kind: "quote"; runs: ParsedDocRun[] }
  | { kind: "code"; text: string }
  | { kind: "table"; header: Inline[][]; rows: Inline[][][]; align: TableAlign[] }
  | { kind: "rule" };

const parseRuns = (runs: readonly DocRun[]): ParsedDocRun[] =>
  runs.map((run) => (run.kind === "text" ? { kind: "text", text: run.text, inline: parseInline(run.text) } : run));

/** Splits a wiki page body into blocks and pre-parses inline Markdown spans for runs and table cells. */
export function parseDocBlocks(body: string): ParsedDocBlock[] {
  return docBlocks(body).map((block): ParsedDocBlock => {
    switch (block.kind) {
      case "heading":
        return { kind: "heading", level: block.level, runs: parseRuns(block.runs) };
      case "paragraph":
        return { kind: "paragraph", runs: parseRuns(block.runs) };
      case "bullet":
        return { kind: "bullet", runs: parseRuns(block.runs), ordinal: block.ordinal };
      case "task":
        return { kind: "task", runs: parseRuns(block.runs), done: block.done, line: block.line };
      case "quote":
        return { kind: "quote", runs: parseRuns(block.runs) };
      case "table":
        return {
          kind: "table",
          header: block.header.map((cell) => parseInline(cell)),
          rows: block.rows.map((row) => row.map((cell) => parseInline(cell))),
          align: block.align,
        };
      default:
        return block;
    }
  });
}
