import type { Value } from "./expr";
import { BlockSpecError } from "./spec";

/**
 * Three review parts of a live block (ADR 0113) about what a change touches, checked and read here once for the web,
 * the phone and the server:
 * - `impact_review` (the domino effect): a price or a time changed, and the agent found where the old value is still
 *   used (files, schedules, things already sent). Each use is picked or left; another event that only shares the old
 *   value is listed apart, kept. What already went out is never changed in place: only a correction is prepared.
 * - `art_xray`: every claim on a piece of art or material (a price, a date, a time, an address), marked confirmed,
 *   calculated, presumed or contradictory, each with the evidence it stands on (a message or a file of the
 *   workspace), and a draft's wrong claims offered for fixing.
 * - `version_restore`: one detail of a file put back as an earlier version had it, the rest of the latest kept.
 * The server grounds every reference (`groundImpactBlock` in packages/engine): files, schedules, sent actions and
 * messages the conversation may see, and a status the agent can't make up.
 */
export const IMPACT_PART_TYPES = ["impact_review", "art_xray", "version_restore"] as const;
export type ImpactPartType = (typeof IMPACT_PART_TYPES)[number];

export const IMPACT_LIMITS = {
  uses: 12,
  kept: 6,
  facts: 10,
  evidence: 3,
  details: 8,
  title: 80,
  value: 80,
  quote: 280,
  why: 160,
} as const;

/** Where a use of the old value lives; the server sets it from what it found, never the agent. */
export const IMPACT_STATUSES = ["draft", "file", "scheduled", "sent"] as const;
export type ImpactStatus = (typeof IMPACT_STATUSES)[number];

/** How sure a claim on a piece is. */
export const FACT_STATUSES = ["confirmed", "calculated", "presumed", "contradictory"] as const;
export type FactStatus = (typeof FACT_STATUSES)[number];

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const ID = /^[a-z0-9]{1,16}$/;

/** What a use or a piece of evidence points at: one of a file (and its version), a schedule, a sent action, a message. */
export interface ImpactRef {
  file?: string;
  version?: number;
  schedule?: string;
  sent?: string;
  message?: string;
}

export interface ImpactUse {
  id: string;
  title: string;
  ref: ImpactRef;
  status: ImpactStatus;
  /** The value as the use has it now, and what it becomes. */
  from: string;
  to: string;
  /** The words around the old value where it was found, so the person sees it is this event's. */
  snippet?: string;
  /** When it goes out (a schedule's next time), ISO; written by the server. */
  at?: string;
}

export interface ImpactKept {
  id: string;
  title: string;
  /** Why it stays: another event that only shares the old value. */
  why: string;
  ref?: ImpactRef;
}

export interface FactEvidence {
  ref: ImpactRef;
  /** The words of the source the claim stands on, as they were written. */
  quote?: string;
}

export interface ArtFact {
  id: string;
  label: string;
  /** The claim as the piece shows it. */
  value: string;
  status: FactStatus;
  evidence: FactEvidence[];
  /** How a calculated claim was reached ("R$ 39 × 2 = R$ 78"). */
  calc?: string;
  /** Why a claim is presumed or contradictory. */
  why?: string;
  /** What the claim should read; offered as a fix to the draft. */
  fix?: string;
  /** Where the claim sits on the art, in percent of its width and height. */
  spot?: { x: number; y: number };
}

export interface RestoreDetail {
  id: string;
  label: string;
  /** The version whose look comes back. */
  from: number;
  /** How the detail was in that version, and how it is now. */
  was: string;
  now: string;
}

export type ImpactReviewPart =
  | {
      type: "impact_review";
      name: string;
      label?: string;
      subject: string;
      from: string;
      to: string;
      items: ImpactUse[];
      kept: ImpactKept[];
    }
  | {
      type: "art_xray";
      name: string;
      label?: string;
      artifactId: string;
      version?: number;
      facts: ArtFact[];
      /** Whether the piece is still a draft (written by the server): only a draft offers fixes. */
      draft?: boolean;
    }
  | {
      type: "version_restore";
      name: string;
      label?: string;
      artifactId: string;
      /** The latest version, which keeps everything but the details put back (written by the server when known). */
      current: number;
      details: RestoreDetail[];
    };

export type ImpactReviewView =
  | {
      kind: "impact_review";
      name: string;
      label: string;
      subject: string;
      from: string;
      to: string;
      items: (ImpactUse & { selected: boolean })[];
      kept: ImpactKept[];
      selected: string[];
      /** Of the picked, how many already went out (only a correction is prepared for those). */
      corrections: number;
    }
  | {
      kind: "art_xray";
      name: string;
      label: string;
      artifactId: string;
      version: number | null;
      draft: boolean;
      facts: (ArtFact & { selected: boolean; fixable: boolean })[];
      counts: Record<FactStatus, number>;
      selected: string[];
    }
  | {
      kind: "version_restore";
      name: string;
      label: string;
      artifactId: string;
      current: number;
      details: (RestoreDetail & { selected: boolean })[];
      selected: string[];
    };

/** What a part's checker lends: the same rules every other part is checked with. */
export interface ImpactChecker {
  text(v: unknown, at: string, max: number, required?: boolean): string;
  name(v: unknown, at: string): string;
  input(name: string, at: string): void;
}

export function isImpactPartType(type: string): type is ImpactPartType {
  return (IMPACT_PART_TYPES as readonly string[]).includes(type);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function list(raw: unknown, at: string, min: number, max: number, what: string): Record<string, unknown>[] {
  if (raw === undefined && min === 0) return [];
  if (!Array.isArray(raw) || raw.length < min || raw.length > max)
    throw new BlockSpecError(`${at} must list ${min} to ${max} ${what}`);
  return raw.map((x, i) => {
    if (!isObject(x)) throw new BlockSpecError(`${at}[${i}] must be an object`);
    return x;
  });
}

function uniqueId(v: unknown, at: string, seen: Set<string>): string {
  if (typeof v !== "string" || !ID.test(v)) throw new BlockSpecError(`${at} must be 1-16 lowercase letters or digits`);
  if (seen.has(v)) throw new BlockSpecError(`${at}: the id "${v}" is used twice`);
  seen.add(v);
  return v;
}

function uuid(v: unknown, at: string): string {
  if (typeof v !== "string" || !UUID.test(v)) throw new BlockSpecError(`${at} must be the id (UUID) you were given`);
  return v.toLowerCase();
}

function version(v: unknown, at: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1)
    throw new BlockSpecError(`${at} must be a version number`);
  return v;
}

/** A reference: exactly one of `file` (with an optional `version`), `schedule`, `sent` or `message`. */
function ref(raw: unknown, at: string, allowed: readonly (keyof ImpactRef)[]): ImpactRef {
  if (!isObject(raw)) throw new BlockSpecError(`${at} must be {${allowed.join("|")}: id}`);
  const keys = allowed.filter((k) => k !== "version" && raw[k] !== undefined);
  if (keys.length !== 1) throw new BlockSpecError(`${at} names exactly one of ${allowed.join(", ")}`);
  const key = keys[0] as Exclude<keyof ImpactRef, "version">;
  const out: ImpactRef = { [key]: uuid(raw[key], `${at}.${key}`) };
  if (key === "file") {
    const v = version(raw.version, `${at}.version`);
    if (v) out.version = v;
  }
  return out;
}

function spot(raw: unknown, at: string): { x: number; y: number } | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw) || typeof raw.x !== "number" || typeof raw.y !== "number")
    throw new BlockSpecError(`${at} must be {x, y} in percent`);
  const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
  return { x: clamp(raw.x), y: clamp(raw.y) };
}

/** One of the three parts as the agent sent it, checked and cleaned (`parseBlockSpec` calls it). */
export function parseImpactPart(
  type: ImpactPartType,
  raw: Record<string, unknown>,
  at: string,
  c: ImpactChecker,
): ImpactReviewPart {
  const L = IMPACT_LIMITS;
  const name = c.name(raw.name, `${at}.name`);
  c.input(name, at);
  const label = c.text(raw.label, `${at}.label`, 80, false);
  const head = { name, ...(label ? { label } : {}) };
  switch (type) {
    case "impact_review": {
      const from = c.text(raw.from, `${at}.from`, L.value).trim();
      const to = c.text(raw.to, `${at}.to`, L.value).trim();
      if (!from || !to || from === to) throw new BlockSpecError(`${at}: from and to must be two different values`);
      const seen = new Set<string>();
      const items = list(raw.items, `${at}.items`, 1, L.uses, "uses").map((x, i): ImpactUse => {
        const where = `${at}.items[${i}]`;
        const status = x.status ?? "file";
        if (!(IMPACT_STATUSES as readonly unknown[]).includes(status))
          throw new BlockSpecError(`${where}.status is one of ${IMPACT_STATUSES.join(", ")}`);
        const snippet = c.text(x.snippet, `${where}.snippet`, L.quote, false).trim();
        const when = typeof x.at === "string" && !Number.isNaN(Date.parse(x.at)) ? x.at : undefined;
        return {
          id: uniqueId(x.id, `${where}.id`, seen),
          title: c.text(x.title, `${where}.title`, L.title).trim(),
          ref: ref(x.ref, `${where}.ref`, ["file", "version", "schedule", "sent"]),
          status: status as ImpactStatus,
          from: c.text(x.from ?? from, `${where}.from`, L.value).trim() || from,
          to: c.text(x.to ?? to, `${where}.to`, L.value).trim() || to,
          ...(snippet ? { snippet } : {}),
          ...(when ? { at: when } : {}),
        };
      });
      const kept = list(raw.kept, `${at}.kept`, 0, L.kept, "kept uses").map((x, i): ImpactKept => {
        const where = `${at}.kept[${i}]`;
        return {
          id: uniqueId(x.id, `${where}.id`, seen),
          title: c.text(x.title, `${where}.title`, L.title).trim(),
          why: c.text(x.why, `${where}.why`, L.why).trim(),
          ...(x.ref !== undefined ? { ref: ref(x.ref, `${where}.ref`, ["file", "version", "schedule", "sent"]) } : {}),
        };
      });
      return {
        type,
        ...head,
        subject: c.text(raw.subject, `${at}.subject`, L.title).trim(),
        from,
        to,
        items,
        kept,
      };
    }
    case "art_xray": {
      const seen = new Set<string>();
      const facts = list(raw.facts, `${at}.facts`, 1, L.facts, "claims").map((x, i): ArtFact => {
        const where = `${at}.facts[${i}]`;
        if (!(FACT_STATUSES as readonly unknown[]).includes(x.status))
          throw new BlockSpecError(`${where}.status is one of ${FACT_STATUSES.join(", ")}`);
        const status = x.status as FactStatus;
        const evidence = list(x.evidence, `${where}.evidence`, 0, L.evidence, "sources").map((e, j) => {
          const quote = c.text(e.quote, `${where}.evidence[${j}].quote`, L.quote, false).trim();
          return {
            ref: ref(e.ref, `${where}.evidence[${j}].ref`, ["file", "version", "message"]),
            ...(quote ? { quote } : {}),
          };
        });
        // A confirmed or contradictory claim stands on something real; a calculated one shows its sum.
        if ((status === "confirmed" || status === "contradictory") && evidence.length === 0)
          throw new BlockSpecError(`${where}: a ${status} claim names the message or file it stands on`);
        const calc = c.text(x.calc, `${where}.calc`, L.why, false).trim();
        if (status === "calculated" && !calc) throw new BlockSpecError(`${where}.calc: show how it was calculated`);
        const why = c.text(x.why, `${where}.why`, L.why, false).trim();
        const fix = c.text(x.fix, `${where}.fix`, L.value, false).trim();
        const s = spot(x.spot, `${where}.spot`);
        return {
          id: uniqueId(x.id, `${where}.id`, seen),
          label: c.text(x.label, `${where}.label`, 40).trim(),
          value: c.text(x.value, `${where}.value`, L.value).trim(),
          status,
          evidence,
          ...(calc ? { calc } : {}),
          ...(why ? { why } : {}),
          ...(fix ? { fix } : {}),
          ...(s ? { spot: s } : {}),
        };
      });
      const v = version(raw.version, `${at}.version`);
      return {
        type,
        ...head,
        artifactId: uuid(raw.artifactId, `${at}.artifactId`),
        ...(v ? { version: v } : {}),
        facts,
        ...(typeof raw.draft === "boolean" ? { draft: raw.draft } : {}),
      };
    }
    case "version_restore": {
      const current = version(raw.current, `${at}.current`);
      if (!current) throw new BlockSpecError(`${at}.current is the file's latest version`);
      const seen = new Set<string>();
      const details = list(raw.details, `${at}.details`, 1, L.details, "details").map((x, i): RestoreDetail => {
        const where = `${at}.details[${i}]`;
        const from = version(x.from, `${where}.from`);
        if (!from || from >= current) throw new BlockSpecError(`${where}.from must be an earlier version than current`);
        return {
          id: uniqueId(x.id, `${where}.id`, seen),
          label: c.text(x.label, `${where}.label`, 60).trim(),
          from,
          was: c.text(x.was, `${where}.was`, L.why).trim(),
          now: c.text(x.now, `${where}.now`, L.why).trim(),
        };
      });
      return { type, ...head, artifactId: uuid(raw.artifactId, `${at}.artifactId`), current, details };
    }
  }
}

/** What a part starts with: every use picked, every contradictory claim with a fix picked, no detail put back. */
export function impactDefaults(p: ImpactReviewPart): Record<string, Value> {
  switch (p.type) {
    case "impact_review":
      return { [p.name]: p.items.map((x) => x.id) };
    case "art_xray":
      return {
        [p.name]:
          p.draft === false ? [] : p.facts.filter((f) => f.status === "contradictory" && f.fix).map((f) => f.id),
      };
    case "version_restore":
      return { [p.name]: [] };
  }
}

/** The words a part shows, for search (`blockSpecText`). */
export function impactText(p: ImpactReviewPart): string[] {
  switch (p.type) {
    case "impact_review":
      return [p.subject, p.from, p.to, ...p.items.map((x) => x.title), ...p.kept.map((x) => x.title)];
    case "art_xray":
      return p.facts.flatMap((f) => [f.label, f.value]);
    case "version_restore":
      return p.details.flatMap((d) => [d.label, d.was]);
  }
}

const stringsOf = (v: Value | undefined): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** A part as the apps draw it, with what the person picked. */
export function viewImpactPart(
  p: ImpactReviewPart,
  key: string,
  values: Record<string, Value>,
): ImpactReviewView & { key: string } {
  const label = p.label ?? "";
  switch (p.type) {
    case "impact_review": {
      const ids = new Set(p.items.map((x) => x.id));
      const selectedSet = new Set<string>();
      for (const id of stringsOf(values[p.name])) {
        if (ids.has(id)) selectedSet.add(id);
      }
      const selected = [...selectedSet];
      let corrections = 0;
      const items = p.items.map((x) => {
        const isSelected = selectedSet.has(x.id);
        if (isSelected && x.status === "sent") corrections += 1;
        return { ...x, selected: isSelected };
      });
      return {
        key,
        kind: "impact_review",
        name: p.name,
        label,
        subject: p.subject,
        from: p.from,
        to: p.to,
        items,
        kept: p.kept,
        selected,
        corrections,
      };
    }
    case "art_xray": {
      const draft = p.draft !== false;
      const fixable = (f: ArtFact) => draft && !!f.fix && f.status !== "confirmed" && f.status !== "calculated";
      const ids = new Set(p.facts.filter(fixable).map((f) => f.id));
      const selectedSet = new Set<string>();
      for (const id of stringsOf(values[p.name])) {
        if (ids.has(id)) selectedSet.add(id);
      }
      const selected = [...selectedSet];
      const counts = { confirmed: 0, calculated: 0, presumed: 0, contradictory: 0 } as Record<FactStatus, number>;
      for (const f of p.facts) counts[f.status] += 1;
      return {
        key,
        kind: "art_xray",
        name: p.name,
        label,
        artifactId: p.artifactId,
        version: p.version ?? null,
        draft,
        facts: p.facts.map((f) => ({ ...f, fixable: ids.has(f.id), selected: selectedSet.has(f.id) })),
        counts,
        selected,
      };
    }
    case "version_restore": {
      const ids = new Set(p.details.map((d) => d.id));
      const selectedSet = new Set<string>();
      for (const id of stringsOf(values[p.name])) {
        if (ids.has(id)) selectedSet.add(id);
      }
      const selected = [...selectedSet];
      return {
        key,
        kind: "version_restore",
        name: p.name,
        label,
        artifactId: p.artifactId,
        current: p.current,
        details: p.details.map((d) => ({ ...d, selected: selectedSet.has(d.id) })),
        selected,
      };
    }
  }
}

/** A picked id added or taken out of a part's list (a checkbox's click), in the order the part lists them. */
export function togglePick(order: readonly string[], picked: readonly string[], id: string): string[] {
  const next = new Set(picked);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return order.filter((x) => next.has(x));
}
