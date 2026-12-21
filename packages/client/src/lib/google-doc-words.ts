import type { Approval, ApprovalPreviewChange } from "../api/types";
import { isDocEdit } from "./approval-kind";

/**
 * What an edit of a Google Doc changes, in words (docs/adr/doug-0219-google-docs-edits.md): on its card, on the round's
 * and in the panel, the same in the web and in the phone's app.
 */
export type Words = (key: string, options?: Record<string, unknown>) => string;

/** What a change sets of the style, in words ("negrito, Título 2, centralizado"). */
export function formatWords(change: ApprovalPreviewChange, t: Words): string {
  const f = change.format;
  if (!f) return "";
  // A space put back to what the document's style says has no number to show.
  const space = (at: "spaceBefore" | "spaceAfter") => {
    const pt = f[at];
    if (pt === undefined) return null;
    return pt === null
      ? t(`approval.preview.format.${at}Style`)
      : t(`approval.preview.format.${at}`, { pt: Math.round(pt * 10) / 10 });
  };
  return [
    f.bold === undefined ? null : t(`approval.preview.format.${f.bold ? "bold" : "notBold"}`),
    f.italic === undefined ? null : t(`approval.preview.format.${f.italic ? "italic" : "notItalic"}`),
    f.heading ? t(`approval.preview.format.${f.heading}`) : null,
    f.bullets === undefined ? null : t(`approval.preview.format.${f.bullets ? "bullets" : "noBullets"}`),
    f.alignment ? t(`approval.preview.format.${f.alignment}`) : null,
    space("spaceBefore"),
    space("spaceAfter"),
  ]
    .filter(Boolean)
    .join(", ");
}

/** How much of an excerpt a line quotes. */
const QUOTE = 44;
const quoted = (text: string) => {
  const said = text.replace(/\s+/g, " ").trim();
  return said.length > QUOTE ? `${said.slice(0, QUOTE).replace(/\s\S*$/, "")}…` : said;
};

/** Where on a presentation a change is, and what it is when it isn't words: "Slide 2", "Slide 3 · slide novo". */
export function slideWords({ slide }: ApprovalPreviewChange, t: Words): string {
  if (!slide) return "";
  return [
    t("approval.googleDoc.slides.place", { n: slide.number }),
    slide.role === "NOTES" ? t("approval.googleDoc.slides.notes") : null,
    slide.what === "text" ? null : t(`approval.googleDoc.slides.what.${slide.what}`),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** A change in one line: "Trocou “X” por “Y”". `asks`: it waits, or was never done. */
export function changeLine(change: ApprovalPreviewChange, asks: boolean, t: Words): string {
  if (change.slide) {
    const where = slideWords(change, t);
    const { kind, slide, before, after } = change;
    const links = (slide.links ?? []).map((l) => ` → ${l}`).join("");
    if (slide.what === "text" && kind !== "format") {
      return `${where}: ${changeLine({ kind, before, after }, asks, t)}${links}`;
    }
    const said = quoted(after.text || before.text);
    const look = slide.what === "text" ? ` · ${t("approval.googleDoc.slides.what.look")}` : "";
    return `${where}${look}${said ? `: “${said}”` : ""}${links}`;
  }
  const what = change.image ? (change.kind === "delete" ? "pictureOut" : "picture") : change.kind;
  return t(`approval.googleDoc.changes.${asks ? "asks" : "did"}.${what}`, {
    was: quoted(change.before.text),
    now: quoted(change.after.text),
    name: change.image?.name ?? "",
    style: formatWords(change, t),
    // The texts are the document's own: React shows them as they are.
    interpolation: { escapeValue: false },
  });
}

/**
 * A card that is one round of edits on one Google Doc, by the document's name ("Mudanças em “Proposta”"): several agents
 * may have asked, so it goes by none of theirs. Null: any other card.
 */
export function roundTitle(items: readonly Approval[], t: Words): string | null {
  const target = items[0]?.preview?.target;
  if (!target || !items.every(isDocEdit)) return null;
  return t("approval.googleDoc.round.title", { title: target.title, interpolation: { escapeValue: false } });
}
