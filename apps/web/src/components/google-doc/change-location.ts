import type { GoogleDocAction, GoogleDocView } from "@dougbot/client";

/** Use the text expected to be present now. Ambiguous or stale matches keep the saved diff. */
export function changeParagraph(paragraphs: GoogleDocView["paragraphs"], action: GoogleDocAction): number {
  const { lead, text, tail } =
    action.state === "done" || action.state === "redone" ? action.change.after : action.change.before;
  const excerpt = (lead + text + tail).trim();
  if (!excerpt) return -1;

  let match = -1;
  for (const [index, paragraph] of paragraphs.entries()) {
    const live = paragraph.segments
      .filter((segment) => segment.mark !== "pending" && segment.mark !== "removed")
      .map((segment) => segment.text)
      .join("");
    const start = live.indexOf(excerpt);
    if (start === -1) continue;
    if (match !== -1 || live.indexOf(excerpt, start + 1) !== -1) return -1;
    match = index;
  }
  return match;
}
