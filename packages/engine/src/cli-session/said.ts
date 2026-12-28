import { createHash } from "node:crypto";

/**
 * What "# This turn" already told a CLI session is not told again (docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-12-24). A resumed session keeps every turn it read, so who the person is, where the conversation is, how to
 * check facts and a memory already given only grow it. Each is said once, again when its words change, and named in the
 * turn's first line while it still holds. Only the blocks marked `standing` count: a line for one turn ("Small talk:
 * answer now…") is always written.
 */

/** The first line of "# This turn". */
export const THIS_TURN_INTRO = "What is true now, for this turn (it replaces what earlier turns said here):";

/** A block of the turn that holds until it changes: what the turn's first line calls it, and its text. */
export interface StandingText {
  name: string;
  text: string;
  /** An exception for this request. Always give it and repeat the normal rule when it returns. */
  temporary?: boolean;
}

export interface Said {
  /** The words last given under each name. */
  standing?: Record<string, string>;
  /** Each memory line given, by the item's id. */
  memory?: Record<string, string>;
  /** The built-in guides last named for a turn. */
  guides?: string;
}

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

const MEMORY_NAME = "memory notes already given";
const MEMORY_INTRO_NAME = "how to read memory notes";
const ITEM_RE = /^- .*\(id ([0-9a-f-]{36})\)$/;
const ALSO_RE = /^(- Also in your memory, open with expand: )(.+)$/;

/** The turn's fixed part without the standing blocks the session already read, and what it knows after it. */
export function unsaid(
  head: string,
  standing: readonly StandingText[],
  recall: string,
  before: Said | undefined,
  /** The memory items the session holds from elsewhere: its essential memory, and what it saved itself. */
  holds: ReadonlySet<string> = new Set(),
  /** Whole authorized blocks, separate from the memory line format. */
  references: readonly StandingText[] = [],
): { head: string; recall: string; said: Said } {
  const said: Said = { standing: { ...before?.standing }, memory: { ...before?.memory } };
  const known = said.standing as Record<string, string>;
  const still: string[] = [];
  let left = head;
  for (const block of standing) {
    if (block.temporary) {
      delete known[block.name];
      continue;
    }
    const text = block.text.trim();
    if (!text) continue;
    const needle = `\n\n${text}`;
    const at = left.indexOf(needle);
    // A block the clip cut is no longer whole: it stays as it is, and isn't counted as said.
    if (at < 0) continue;
    const hash = hashOf(text);
    if (known[block.name] === hash) {
      left = left.slice(0, at) + left.slice(at + needle.length);
      still.push(block.name);
    } else known[block.name] = hash;
  }
  const memory = unsaidMemory(recall, said, holds);
  if (memory.again) still.push(MEMORY_NAME);
  const notes = [memory.text];
  for (const { name, text, temporary } of references) {
    // Two consultations can return identical words. Each is a new delivery.
    if (temporary) {
      delete known[name];
      notes.push(text);
      continue;
    }
    const hash = hashOf(text);
    if (known[name] === hash) still.push(name);
    else {
      known[name] = hash;
      notes.push(text);
    }
  }
  if (still.length > 0) left = left.replace(THIS_TURN_INTRO, () => stillHolds(still));
  return { head: left, recall: notes.filter(Boolean).join("\n\n"), said };
}

const stillHolds = (names: string[]) =>
  `What is true now, replacing what earlier turns said here. Unchanged: ${names.join(", ")}.`;

/** The recalled memory without the lines given before; "" when nothing is left. The paragraph on how to read it goes once. */
function unsaidMemory(recall: string, said: Said, holds: ReadonlySet<string>): { text: string; again: boolean } {
  const given = said.memory as Record<string, string>;
  const known = said.standing as Record<string, string>;
  const [heading, intro, ...lines] = recall.trim().split("\n");
  if (!heading || !intro || lines.length === 0) return { text: recall, again: false };
  let outside = false;
  let again = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (line.startsWith("<external_data")) outside = true;
    else if (line.startsWith("</external_data")) outside = false;
    const item: RegExpExecArray | null = outside ? null : ITEM_RE.exec(line);
    const also = outside ? null : ALSO_RE.exec(line);
    if (also) {
      // Named only while it wasn't: an item given whole, or named before, is already there to open.
      const names = (also[2] ?? "").split("; ").filter((name) => {
        const id = /\(id ([0-9a-f-]{36})\)$/.exec(name)?.[1];
        if (!id || !(given[id] || holds.has(id))) {
          if (id) given[id] = "named";
          return true;
        }
        again = true;
        return false;
      });
      if (names.length > 0) kept.push(`${also[1]}${names.join("; ")}`);
      continue;
    }
    const id = item?.[1];
    if (id) {
      const hash = hashOf(line);
      if (given[id] === hash || holds.has(id)) {
        again = true;
        continue;
      }
      given[id] = hash;
    }
    kept.push(line);
  }
  if (kept.length === 0) return { text: "", again };
  const hash = hashOf(intro);
  const told = known[MEMORY_INTRO_NAME] === hash;
  known[MEMORY_INTRO_NAME] = hash;
  return { text: [heading, ...(told ? [] : [intro]), ...kept].join("\n"), again };
}
