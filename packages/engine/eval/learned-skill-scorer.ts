/**
 * Pure reply-format scorer for learned skills (docs/adr/doug-0133-task-rules-in-skills.md).
 * Adapted from milind-soni/OpenMausBot (Apache-2.0, PR #8427: evals/scorers/learned-skill.ts).
 */

export interface ReplyFormat {
  sections: readonly string[];
  last?: string;
  items?: {
    section: string;
    patterns: readonly string[];
  };
}

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ");
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const HEADING = /^\s*(?:#{1,6}\s+.+|\*\*[^*]+\*\*:?\s*|__[^_]+__:?\s*|[\p{Lu}][\p{L}\p{N}\s/&-]{1,40}:\s*)$/u;
const ITEM = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;

/** Line index of the heading naming `section`, or -1. Accent-insensitive for EN and PT-BR headings. */
function headingAt(lines: readonly string[], section: string): number {
  const target = escapeRegex(section.normalize("NFD").replace(/\p{M}/gu, "").trim());
  const name = new RegExp(`^[\\s#*_]*${target}(?:\\b|$)`, "iu");
  return lines.findIndex((line) => HEADING.test(line) && name.test(line.normalize("NFD").replace(/\p{M}/gu, "")));
}

/** Returns whether `parts` appear in `text` in order (accent- and whitespace-normalized). */
export function inOrder(text: string, parts: readonly string[]): boolean {
  const folded = fold(text);
  let from = 0;
  for (const part of parts) {
    const target = fold(part);
    const at = folded.indexOf(target, from);
    if (at < 0) return false;
    from = at + target.length;
  }
  return true;
}

/** Returns a human-readable reason why `text` breaks `format`, or null when all requirements hold. */
export function replyFormatProblem(text: string, format: ReplyFormat): string | null {
  const lines = text.split(/\r?\n/);
  const at = format.sections.map((section) => headingAt(lines, section));
  const missing = format.sections.filter((_, index) => (at[index] ?? -1) < 0);
  if (missing.length > 0) return `no heading for ${missing.join(", ")}`;
  for (let index = 1; index < at.length; index += 1) {
    if ((at[index] ?? -1) < (at[index - 1] ?? -1)) {
      return `${format.sections[index]} comes before ${format.sections[index - 1]}`;
    }
  }
  if (format.last !== undefined) {
    const lastAt = headingAt(lines, format.last);
    if (lastAt < 0) return `no heading for ${format.last}`;
    const after = lines.slice(lastAt + 1).find((line) => HEADING.test(line) && line.trim());
    if (after !== undefined) return `${format.last} is not last: "${after.trim()}" follows it`;
  }
  if (format.items !== undefined) {
    const start = headingAt(lines, format.items.section);
    if (start < 0) return `no heading for ${format.items.section}`;
    const end = lines.findIndex((line, index) => index > start && HEADING.test(line));
    const items = lines.slice(start + 1, end < 0 ? undefined : end).flatMap((line) => ITEM.exec(line)?.[1] ?? []);
    if (items.length === 0) return `no list items under ${format.items.section}`;
    const patterns = format.items.patterns.map((pattern) => new RegExp(pattern, "u"));
    const bad = items.find((item) => patterns.some((pattern) => !pattern.test(item)));
    if (bad !== undefined) {
      const lacking = format.items.patterns.filter((pattern) => !new RegExp(pattern, "u").test(bad));
      return `"${bad.trim()}" lacks ${lacking.join(" and ")}`;
    }
  }
  return null;
}
