/*
 * Every AI the person and their workspace connected, on the lab's rail right above their face, as the lab draws them
 * (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26; the owner, 27 November 2026: "Uso das IAs: quero que
 * mostre igual no lab, todas as IAs conectadas"). One button per AI: its maker's logo inside a ring whose arcs are
 * what is left of its windows (the longest outside, the shorter inside), a fresh plan a full green ring, amber under
 * 30% left, red under 10% left or at the limit (`ringLevel`); an AI that tells no windows (an API key, a plan nobody
 * read yet) its logo in the bare track. While they all fit, one ring per account; past that one per maker; past the
 * rail's room (measured, as the lab does), the tightest keep theirs and one more ring counts the rest ("+N"). Then,
 * where the workspace has them, the Mídia credits. Resting the pointer on one opens the lab's card with each of its
 * AIs; a click opens Configurações › Uso (the credits: Mídia). Nothing shows while nothing is connected.
 */
import type { Credential, PlanUsage } from "@dougbot/client";
import { useAiAccounts, useCredentials, useMediaOverview } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { providerLabel } from "@dougbot/client/lib/providers";
import { Icon, type PlanLevel, Popover, ProviderLogo, planState, planWindows, useHoverCard } from "@dougbot/ui";
import { markOf } from "@dougbot/ui/brand/marks";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { type RefObject, useEffect, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useDirectory } from "@/hooks/useDirectory";
import { connectedPlanLines, planMeterText } from "@/lib/plan-usage";
import { useOrg } from "../org-context";
import { useMediaOn } from "../SidebarSetup";

/** As long as the lab's hover cards wait before opening. */
const OPEN_MS = 250;
/** How many rings the rail starts with before it measures its room (the lab's `START_RING_PLACES`). */
const START_RING_PLACES = 5;
/** What the rail keeps free between its pages and its foot (the lab's `RAIL_MIN_FREE`). */
const RAIL_MIN_FREE = 12;
/** The ring's drawing, as the lab's: 34 across, 2.25 thick, a window's arc 4.5 inside the one around it. */
const RING = { size: 34, stroke: 2.25, spacing: 4.5 };
/** Shortest first: the order a plan's windows nest in, the longest outside. */
const LENGTH = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "monthly", "other"];
/** A window's length in minutes, for the card's pace mark (where an even use would stand now). */
const MINUTES: Record<string, number> = {
  five_hour: 300,
  seven_day: 10_080,
  seven_day_opus: 10_080,
  seven_day_sonnet: 10_080,
  monthly: 43_200,
};

type Window = ReturnType<typeof planWindows<PlanUsage["windows"][number]>>[number];

/** One connected AI: a plan (with its windows once known) or a workspace's API key (none). */
export interface AiRow {
  key: string;
  logo: string;
  name: string;
  /** A plan's usage; null for a plan nobody read yet. */
  usage: PlanUsage | null;
  /** An API key: its maker says no limits here. */
  apiKey: boolean;
}

/** What is left of a window, as the lab rounds it. */
const leftOf = (used: number) => Math.max(0, Math.round(100 - used));

/**
 * As the lab draws it (dougbot-079 `usageTone`): the arc is what is left of a window, so a fresh plan is a full green
 * ring; amber under 30% left, red under 10% left or at the limit.
 */
function ringLevel(used: number, limited = false): PlanLevel {
  const left = 100 - used;
  if (limited || left <= 0) return "limited";
  if (left < 10) return "critical";
  return left < 30 ? "almost" : "ok";
}

const windowsOf = (row: AiRow): Window[] => (row.usage ? planWindows(row.usage) : []);

/** The windows a ring draws, outside in: the plan's own (not a single model's), the two longest. */
function ringWindows(row: AiRow): Window[] {
  const rows = windowsOf(row);
  const own = rows.filter((w) => w.kind !== "other");
  const pool = own.length > 0 ? own : rows.slice(0, 1);
  return [...pool]
    .sort((a, b) => LENGTH.indexOf(a.kind) - LENGTH.indexOf(b.kind))
    .slice(-2)
    .reverse();
}

/** What is left of a row's tightest window; 100 for one that tells none. */
function rowLeft(row: AiRow): number {
  if (!row.usage) return 100;
  const { state, used } = planState(row.usage);
  return state === "limited" ? 0 : leftOf(used);
}

/** A ring: the row it draws (the tightest that tells windows) and the others it stands for. */
interface Ring {
  rows: AiRow[];
}
const ringRow = (ring: Ring): AiRow => {
  const read = ring.rows.filter((r) => windowsOf(r).length > 0);
  return (read.length > 0 ? read : ring.rows).reduce((a, b) => (rowLeft(b) < rowLeft(a) ? b : a));
};
const ringLeft = (ring: Ring) => Math.min(...ring.rows.map(rowLeft));
const ringButtonLevel = (ring: Ring): PlanLevel => {
  const row = ringRow(ring);
  if (!row.usage) return "ok";
  const { state, used } = planState(row.usage);
  return ringLevel(used, state === "limited");
};
/** A maker's rows on one ring (the lab's `providerRings`), in the order they came. */
function byMaker(rows: readonly AiRow[]): Ring[] {
  const groups = new Map<string, AiRow[]>();
  for (const r of rows) {
    const maker = markOf(r.logo) ?? r.logo;
    groups.set(maker, [...(groups.get(maker) ?? []), r]);
  }
  return [...groups.values()].map((group) => ({ rows: group }));
}

/** The rings the rail has room for (the lab's `ringLayout`): one per AI, else per maker, else the tightest and "+N". */
export function ringLayout(rows: readonly AiRow[], slots: number): { shown: Ring[]; more: AiRow[] } {
  if (rows.length <= slots) return { shown: rows.map((r) => ({ rows: [r] })), more: [] };
  const all = byMaker(rows);
  if (all.length <= slots) return { shown: all, more: [] };
  const kept = new Set([...all].sort((a, b) => ringLeft(a) - ringLeft(b)).slice(0, Math.max(1, slots - 1)));
  return { shown: all.filter((r) => kept.has(r)), more: all.filter((r) => !kept.has(r)).flatMap((r) => r.rows) };
}

/** The workspace's API keys as AIs: one per key, its maker's name (and its own where the maker has two). */
function keyRows(keys: readonly Credential[]): AiRow[] {
  const live = keys.filter((k) => !k.revokedAt && !k.copyOf);
  return live.map((k) => {
    const maker = providerLabel(k.provider);
    const twins = live.filter((o) => o.provider === k.provider).length > 1;
    const name = k.provider === "custom" ? k.label : twins && k.label !== maker ? `${maker} · ${k.label}` : maker;
    return { key: `key:${k.id}`, logo: k.provider, name, usage: null, apiKey: true };
  });
}

/** The arcs: one track and one fill per window, nested. With no windows, the outer track alone. */
function Rings({ windows }: { windows: readonly Window[] }) {
  const c = RING.size / 2;
  const outer = (RING.size - RING.stroke) / 2;
  const shown = windows.length > 0 ? windows : [null];
  return (
    <svg className="lab-usage__ring" viewBox={`0 0 ${RING.size} ${RING.size}`} fill="none" aria-hidden="true">
      {shown.map((w, i) => (
        <g key={w ? `${w.kind}:${w.label ?? i}` : "track"}>
          <circle className="lab-usage__track" cx={c} cy={c} r={outer - i * RING.spacing} strokeWidth={RING.stroke} />
          {w && leftOf(w.used) > 0 && (
            <circle
              className="lab-usage__arc"
              data-level={ringLevel(w.used)}
              cx={c}
              cy={c}
              r={outer - i * RING.spacing}
              strokeWidth={RING.stroke}
              strokeLinecap="round"
              pathLength={100}
              strokeDasharray={`${leftOf(w.used)} 100`}
            />
          )}
        </g>
      ))}
    </svg>
  );
}

/** "2 d 4 h", "3 h 10 min", "25 min": how long until a window renews, as the lab's card says it. */
function resetIn(t: TFunction, iso: string | undefined, now: number) {
  if (!iso) return "";
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const total = Math.ceil(ms / 60_000);
  const days = Math.floor(total / 1_440);
  const hours = Math.floor((total % 1_440) / 60);
  const minutes = total % 60;
  if (days > 0) return t("lab.aiUsageResetDays", { days, hours });
  if (hours > 0) return t("lab.aiUsageResetHours", { hours, minutes });
  return t("lab.aiUsageResetMinutes", { minutes });
}

/** Where an even use of the window would leave it now, as a share of what is left (the lab's pace mark). */
function paceOf(w: Window, now: number): number | null {
  const length = MINUTES[w.kind];
  if (!length || !w.resetsAt) return null;
  const left = (Date.parse(w.resetsAt) - now) / 60_000;
  if (!(left > 0) || left > length * 1.05) return null;
  return Math.min(100, (left / length) * 100);
}

/** The lab's usage card: a heading, then each AI (its logo, its name, a row per window or a line saying why none). */
function UsageCard({ rows }: { rows: readonly AiRow[] }) {
  const { t, i18n } = useTranslation();
  const text = planMeterText(t, i18n.language);
  const now = Date.now();
  return (
    <>
      <header className="lab-usage__head">
        <Icon name="chart" size={16} />
        <h2 className="lab-usage__title">{t("lab.aiUsage")}</h2>
      </header>
      <ul className="lab-usage__plans">
        {rows.map((row) => {
          const windows = windowsOf(row);
          return (
            <li key={row.key} className="lab-usage__plan">
              <ProviderLogo id={row.logo} size="xs" className="lab-usage__mark" />
              {windows.length > 0 ? (
                <>
                  <strong className="lab-usage__name">{row.name}</strong>
                  <span className="lab-usage__windows">
                    {windows.map((w, i) => {
                      const left = leftOf(w.used);
                      const pace = paceOf(w, now);
                      return (
                        <span
                          key={`${w.kind}:${w.label ?? i}`}
                          className="lab-usage__window"
                          data-level={ringLevel(w.used)}
                        >
                          <span className="lab-usage__label">{text.window(w)}</span>
                          <span className="lab-usage__bar" aria-hidden="true">
                            <span className="lab-usage__fill" style={{ inlineSize: `${left}%` }} />
                            {pace !== null && (
                              <span className="lab-usage__pace" style={{ insetInlineStart: `${pace}%` }} />
                            )}
                          </span>
                          <strong className="lab-usage__pct">{t("lab.aiUsageLeft", { percent: left })}</strong>
                          <span className="lab-usage__reset">{resetIn(t, w.resetsAt ?? undefined, now)}</span>
                        </span>
                      );
                    })}
                  </span>
                </>
              ) : (
                <>
                  <span className="lab-usage__copy">
                    <strong className="lab-usage__name">{row.name}</strong>
                    <span className="lab-usage__meta">
                      {row.apiKey ? t("lab.aiUsageNoReading") : t("lab.aiUsageNoLimit")}
                    </span>
                  </span>
                  <strong className="lab-usage__value">
                    {row.apiKey ? t("lab.aiUsageNotReported") : t("lab.aiUsageUnavailable")}
                  </strong>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** A ring's name: its AIs, each with what is left of its windows. */
function useRingLabel() {
  const { t, i18n } = useTranslation();
  const text = planMeterText(t, i18n.language);
  return (rows: readonly AiRow[]) =>
    t("lab.aiUsageOf", {
      plans: rows
        .map((r) => {
          const left = windowsOf(r).map(
            (w) => `${text.window(w)} ${t("lab.aiUsageLeft", { percent: leftOf(w.used) })}`,
          );
          return [
            r.name,
            ...(left.length ? left : [r.apiKey ? t("lab.aiUsageNoReading") : t("lab.aiUsageNoLimit")]),
          ].join(", ");
        })
        .join("; "),
    });
}

/** One button on the rail with the lab's card beside it. */
function RailCardButton({
  label,
  className,
  level,
  card,
  onOpen,
  ring,
  children,
}: {
  label: string;
  className: string;
  level?: PlanLevel;
  card: React.ReactNode;
  onOpen: () => void;
  ring?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const hover = useHoverCard(OPEN_MS);
  // Looking at a ring's card: the plans' usage is read again (it comes back as `machine.updated`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once each time it opens
  useEffect(() => {
    if (hover.open && ring) void api.machines.refreshAccountUsage(org.id).catch(() => undefined);
  }, [hover.open]);
  return (
    <Popover
      hover={hover}
      side="left"
      align="end"
      sideOffset={12}
      label={t("lab.aiUsage")}
      className="lab-usage__card"
      trigger={
        <button
          type="button"
          className={`lab-rail__button ${className}`}
          data-level={level}
          data-ring={ring ? "" : undefined}
          aria-label={label}
          // A click opens the page, as the lab's ring does; the card is the pointer's.
          onClick={(e) => {
            e.preventDefault();
            hover.close();
            onOpen();
          }}
        >
          {children}
        </button>
      }
    >
      {card}
    </Popover>
  );
}

/**
 * How many rings the rail has room for (the lab's measure): the rail's height less its pages, its foot without the
 * rings and `RAIL_MIN_FREE`, by a button's slot. Inline (the phone's drawer) and before any layout, `START_RING_PLACES`.
 */
function useRingSlots(rail: RefObject<HTMLElement | null> | undefined, inline: boolean, deps: unknown) {
  const [slots, setSlots] = useState(START_RING_PLACES);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again whenever what the rail shows changes
  useLayoutEffect(() => {
    const nav = rail?.current;
    if (inline || !nav || typeof ResizeObserver === "undefined") return;
    const pages = nav.querySelector<HTMLElement>(".lab-rail__group:not(.lab-rail__end)");
    const end = nav.querySelector<HTMLElement>(".lab-rail__end");
    if (!pages || !end) return;
    const measure = () => {
      const button = end.lastElementChild;
      if (!(button instanceof HTMLElement) || nav.getBoundingClientRect().height === 0) return;
      const slot = button.offsetHeight + Number.parseFloat(getComputedStyle(end).rowGap || "0");
      if (!(slot > 0)) return;
      const rendered = end.querySelectorAll("[data-ring]").length;
      const endWithoutRings = end.offsetHeight - rendered * slot;
      const free =
        nav.getBoundingClientRect().bottom -
        Number.parseFloat(getComputedStyle(nav).paddingBottom || "0") -
        pages.getBoundingClientRect().bottom -
        endWithoutRings -
        RAIL_MIN_FREE;
      setSlots(Math.max(1, Math.floor(free / slot)));
    };
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    for (const el of [nav, pages, end]) observer.observe(el);
    measure();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [rail, inline, deps]);
  return slots;
}

/** The person's connected AIs as rings right above their face on the rail, then the Mídia credits. */
export function RailUsage({ rail, inline = false }: { rail?: RefObject<HTMLElement | null>; inline?: boolean }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const navigate = useNavigate();
  const dir = useDirectory(org.id);
  const label = useRingLabel();
  const ai = useAiAccounts(org.id);
  const keys = useCredentials(org.id, can(org, "manage_credentials")).data;
  const mediaOn = useMediaOn();
  const media = useMediaOverview(org.id, mediaOn).data;
  const rows: AiRow[] = [
    ...connectedPlanLines(t, ai.data, dir.agents, me.user.id).map((p) => ({ ...p, apiKey: false })),
    ...keyRows(keys ?? []),
  ];
  const credits = mediaOn && media ? media.balance : null;
  const slots = useRingSlots(rail, inline, `${rows.length}:${credits !== null}`);
  if (rows.length === 0 && credits === null) return null;
  const { shown, more } = ringLayout(rows, slots);
  const usage = () =>
    void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "usage" } });
  const number = new Intl.NumberFormat(i18n.language);
  const compact = new Intl.NumberFormat(i18n.language, { notation: "compact", maximumFractionDigits: 1 });
  return (
    <>
      {shown.map((ring) => {
        const top = ringRow(ring);
        return (
          <RailCardButton
            key={ring.rows.map((r) => r.key).join("|")}
            ring
            label={label(ring.rows)}
            className="lab-usage"
            level={ringButtonLevel(ring)}
            card={<UsageCard rows={ring.rows} />}
            onOpen={usage}
          >
            <Rings windows={ringWindows(top)} />
            <ProviderLogo id={top.logo} size="xs" className="lab-usage__logo" />
          </RailCardButton>
        );
      })}
      {more.length > 0 && (
        <RailCardButton
          ring
          label={label(more)}
          className="lab-usage lab-usage--more"
          card={<UsageCard rows={more} />}
          onOpen={usage}
        >
          <Rings windows={[]} />
          <span className="lab-usage__count" aria-hidden="true">
            +{more.length}
          </span>
        </RailCardButton>
      )}
      {credits !== null && (
        <RailCardButton
          label={t("lab.aiUsageCreditsOf", { name: t("shell.media"), credits: number.format(credits) })}
          className="lab-usage-credits"
          card={
            <ul className="lab-usage__plans" aria-label={t("shell.media")}>
              <li className="lab-usage__plan">
                <Icon name="image" size={16} />
                <span className="lab-usage__copy">
                  <strong className="lab-usage__name">{t("shell.media")}</strong>
                  <span className="lab-usage__meta">{t("lab.aiUsageCredits")}</span>
                </span>
                <strong className="lab-usage__value">{number.format(credits)}</strong>
              </li>
            </ul>
          }
          onOpen={() => void navigate({ to: "/org/$orgId/media", params: { orgId: org.id } })}
        >
          <Icon name="image" size={16} />
          <span className="lab-usage-credits__count" data-level={credits > 0 ? "ok" : "critical"} aria-hidden="true">
            {compact.format(credits)}
          </span>
        </RailCardButton>
      )}
    </>
  );
}
