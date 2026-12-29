import type { BlockViewPart, ImpactRef } from "@dougbot/ui/blocks/spec";
import type { TFunction } from "i18next";

/**
 * What the impact blocks (ADR 0113, `packages/ui/src/blocks/impact-review.ts`) send to the agent and say before they
 * do, the same on the web and the phone: the message names every file, schedule and sent item by its id so the agent
 * acts on exactly those, keeps what was left out or kept apart, and sends nothing (what already went out gets only a
 * correction prepared for approval). The block asks once more before it speaks (`confirm…` lines).
 */

export type DominoView = Extract<BlockViewPart, { kind: "impact_review" }>;
export type XrayView = Extract<BlockViewPart, { kind: "art_xray" }>;
export type RestoreView = Extract<BlockViewPart, { kind: "version_restore" }>;

/** A reference as the agent reads it in the message ("arquivo 0190…"): the kind and the id it acts on. */
export function refWords(t: TFunction, ref: ImpactRef | undefined): string {
  if (!ref) return "";
  if (ref.file) return t("impactReview.ref.file", { id: ref.file });
  if (ref.schedule) return t("impactReview.ref.schedule", { id: ref.schedule });
  if (ref.sent) return t("impactReview.ref.sent", { id: ref.sent });
  return "";
}

/** The message the domino block sends: the picked uses, the ones left alone, the other events kept. */
export function dominoSay(t: TFunction, p: DominoView): string {
  const picked = p.items.filter((x) => x.selected);
  if (picked.length === 0) return "";
  const lines = [t("impactReview.domino.sayHead", { subject: p.subject, from: p.from, to: p.to })];
  for (const x of picked)
    lines.push(
      x.status === "sent"
        ? t("impactReview.domino.sayCorrection", { title: x.title, ref: refWords(t, x.ref) })
        : t("impactReview.domino.sayEdit", { title: x.title, ref: refWords(t, x.ref), from: x.from, to: x.to }),
    );
  const left = p.items.filter((x) => !x.selected).map((x) => x.title);
  if (left.length) lines.push(t("impactReview.domino.sayLeft", { list: left.join(", ") }));
  if (p.kept.length) lines.push(t("impactReview.domino.sayKept", { list: p.kept.map((x) => x.title).join(", ") }));
  return lines.join("\n");
}

/** What the domino block says before it sends: how many adjustments, and how many corrections wait for approval. */
export function dominoConfirm(t: TFunction, p: DominoView): string[] {
  const out = [t("impactReview.domino.confirmLine", { count: p.selected.length })];
  if (p.corrections > 0) out.push(t("impactReview.domino.confirmCorrections", { count: p.corrections }));
  return out;
}

/** The message the X-ray sends: only the picked claims, each with its fix and the source it stands on. */
export function xraySay(t: TFunction, p: XrayView, sourceOf?: (factId: string) => string | null): string {
  const picked = p.facts.filter((f) => f.selected && f.fixable && f.fix);
  if (picked.length === 0) return "";
  const lines = [
    t("impactReview.xray.sayHead", { ref: refWords(t, { file: p.artifactId }), version: p.version ?? "" }),
  ];
  for (const f of picked) {
    const source = sourceOf?.(f.id) ?? (f.evidence[0]?.quote ? `"${f.evidence[0].quote}"` : null);
    lines.push(
      t("impactReview.xray.sayFix", { label: f.label, value: f.value, fix: f.fix }) +
        (source ? t("impactReview.xray.saySource", { source }) : ""),
    );
  }
  lines.push(t("impactReview.xray.sayEnd"));
  return lines.join("\n");
}

/** The message the restore block sends: the picked details from their versions, everything else of the latest kept. */
export function restoreSay(t: TFunction, p: RestoreView): string {
  const picked = p.details.filter((d) => d.selected);
  if (picked.length === 0) return "";
  const ref = refWords(t, { file: p.artifactId });
  return [
    t("impactReview.restore.sayHead", { ref, current: p.current }),
    ...picked.map((d) => t("impactReview.restore.sayItem", { label: d.label, from: d.from, was: d.was, now: d.now })),
    t("impactReview.restore.sayEnd", { current: p.current }),
  ].join("\n");
}

const WHEN_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function whenFormatter(language: string): Intl.DateTimeFormat {
  let formatter = WHEN_FORMATTERS.get(language);
  if (!formatter) {
    if (WHEN_FORMATTERS.size >= 16) WHEN_FORMATTERS.clear();
    formatter = new Intl.DateTimeFormat(language, {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    WHEN_FORMATTERS.set(language, formatter);
  }
  return formatter;
}

/** A schedule's time as a person reads it ("qui., 18 de dez., 09:00"), in their language. */
export function whenWords(iso: string | undefined, language: string): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return whenFormatter(language).format(at);
}
