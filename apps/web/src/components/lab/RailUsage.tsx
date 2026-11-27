/*
 * The person's AI plans on the lab's rail, right above their face (docs/adr/doug-0045-simple-mode.md, addendum
 * 2026-11-26; the owner, 27 November 2026: "a IA em cima do avatar, igual é no lab"). One button per maker: its logo
 * inside a ring whose arcs are what is left of the plan's windows (the longest window outside, the shorter one
 * inside), as the lab draws it: a fresh plan a full green ring, amber under 30% left, red under 10% left or at the
 * limit (`ringLevel`). Past `MAX_RINGS` makers, the tightest
 * stays and one more ring counts the rest. Resting the pointer on one opens a card with each account's windows; a
 * click opens Configurações › Uso. Nothing shows while none of the person's plans says its limits (`ownPlanLines`):
 * the account menu no longer carries the plan.
 */
import type { PlanUsage } from "@dougbot/client";
import { useAiAccounts } from "@dougbot/client";
import {
  Icon,
  Meter,
  PLAN_ALMOST,
  type PlanLevel,
  Popover,
  ProviderLogo,
  planState,
  planWindows,
  useHoverCard,
} from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useDirectory } from "@/hooks/useDirectory";
import { ownPlanLines, planMeterText, planWord } from "@/lib/plan-usage";
import { useOrg } from "../org-context";

/** As long as the lab's hover cards wait before opening. */
const OPEN_MS = 250;
/** How many makers get a ring of their own; the rest share one that counts them. */
const MAX_RINGS = 2;
/** The ring's drawing, as the lab's: 34 across, 2.25 thick, a window's arc 4.5 inside the one around it. */
const RING = { size: 34, stroke: 2.25, spacing: 4.5 };
/** Shortest first: the order a plan's windows nest in, the longest outside. */
const LENGTH = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "monthly", "other"];

interface Plan {
  key: string;
  logo: string;
  name: string;
  usage: PlanUsage;
}
type Window = ReturnType<typeof planWindows<PlanUsage["windows"][number]>>[number];

/** A plan's state, for the ring and the card: its windows' levels, and the plan's own. */
const stateOf = (usage: PlanUsage) => {
  const { state, used } = planState(usage);
  return { level: ringLevel(used, state === "limited"), used };
};

/** The windows a ring draws, outside in: the plan's own (not a single model's), the two longest. */
function ringWindows(usage: PlanUsage): Window[] {
  const rows = planWindows(usage);
  const own = rows.filter((w) => w.kind !== "other");
  const pool = own.length > 0 ? own : rows.slice(0, 1);
  return [...pool]
    .sort((a, b) => LENGTH.indexOf(a.kind) - LENGTH.indexOf(b.kind))
    .slice(-2)
    .reverse();
}

/** The plans by maker, in the order they came; a group's ring is its fullest plan's. */
function byMaker(plans: readonly Plan[]) {
  const groups = new Map<string, Plan[]>();
  for (const p of plans) groups.set(p.logo, [...(groups.get(p.logo) ?? []), p]);
  return [...groups.values()].map((group) => ({
    group,
    top: group.reduce((a, b) => (stateOf(b.usage).used > stateOf(a.usage).used ? b : a)),
  }));
}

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

/** The arcs: one track and one fill per window, nested. With `windows` empty, the track alone (the "+N" ring). */
function Rings({ windows }: { windows: readonly Window[] }) {
  const c = RING.size / 2;
  const outer = (RING.size - RING.stroke) / 2;
  const shown = windows.length > 0 ? windows : [null];
  return (
    <svg className="lab-usage__ring" viewBox={`0 0 ${RING.size} ${RING.size}`} fill="none" aria-hidden="true">
      {shown.map((w, i) => (
        <g key={w ? `${w.kind}:${w.label ?? i}` : "track"}>
          <circle className="lab-usage__track" cx={c} cy={c} r={outer - i * RING.spacing} strokeWidth={RING.stroke} />
          {w && w.used < 100 && (
            <circle
              className="lab-usage__arc"
              data-level={ringLevel(w.used)}
              cx={c}
              cy={c}
              r={outer - i * RING.spacing}
              strokeWidth={RING.stroke}
              strokeLinecap="round"
              pathLength={100}
              strokeDasharray={`${Math.max(0, 100 - w.used)} 100`}
            />
          )}
        </g>
      ))}
    </svg>
  );
}

/** The card: each plan's mark, name and state, then a row per window (its name, a bar, the percent, when it renews). */
function UsageCard({ plans }: { plans: readonly Plan[] }) {
  const { t, i18n } = useTranslation();
  const text = planMeterText(t, i18n.language);
  return (
    <>
      <header className="lab-usage__head">
        <Icon name="chart" size={16} />
        <h2 className="lab-usage__title">{t("lab.aiUsage")}</h2>
      </header>
      <ul className="lab-usage__plans">
        {plans.map((p) => {
          const word = planWord(t, i18n.language, p.usage);
          return (
            <li key={p.key} className="lab-usage__plan">
              <ProviderLogo id={p.logo} size="xs" />
              <span className="lab-usage__name">{p.name}</span>
              {word && (
                <span className="lab-usage__state" data-level={stateOf(p.usage).level}>
                  {word}
                </span>
              )}
              {planWindows(p.usage).map((w, i) => (
                <span key={`${w.kind}:${w.label ?? i}`} className="lab-usage__window" data-level={ringLevel(w.used)}>
                  <span className="lab-usage__label">{text.window(w)}</span>
                  <Meter value={w.used} max={100} label={text.window(w)} marks={[PLAN_ALMOST]} />
                  <span className="lab-usage__pct">{w.used}%</span>
                  <span className="lab-usage__reset">{w.resetsAt && w.used > 0 ? text.resets(w.resetsAt) : ""}</span>
                </span>
              ))}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** One ring on the rail with its card. */
function RingButton({
  plans,
  windows,
  logo,
  count,
  level,
}: {
  plans: readonly Plan[];
  windows: readonly Window[];
  logo: string | null;
  count?: number;
  level: PlanLevel;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const navigate = useNavigate();
  const card = useHoverCard(OPEN_MS);
  const text = planMeterText(t, i18n.language);
  const refresh = () => void api.machines.refreshAccountUsage(org.id).catch(() => undefined);
  // Looking at the card: the plans' usage is looked up again (it comes back as `machine.updated`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once each time it opens
  useEffect(() => {
    if (card.open) refresh();
  }, [card.open]);
  // Its name says what the card shows: each plan with its windows' use.
  const said = plans
    .map((p) => {
      const word = planWord(t, i18n.language, p.usage);
      const used = planWindows(p.usage).map((w) => `${text.window(w)} ${w.used}%`);
      return [p.name, word, ...used].filter(Boolean).join(", ");
    })
    .join("; ");
  return (
    <Popover
      hover={card}
      side="left"
      align="end"
      sideOffset={12}
      label={t("lab.aiUsage")}
      className="lab-usage__card"
      trigger={
        <button
          type="button"
          className="lab-rail__button lab-usage"
          data-level={level}
          aria-label={t("lab.aiUsageOf", { plans: said })}
          // A click opens Uso, as the lab's ring does; the card is the pointer's.
          onClick={(e) => {
            e.preventDefault();
            card.close();
            void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "usage" } });
          }}
        >
          <Rings windows={windows} />
          {logo ? (
            <ProviderLogo id={logo} size="xs" className="lab-usage__logo" />
          ) : (
            <span className="lab-usage__count" aria-hidden="true">
              +{count}
            </span>
          )}
        </button>
      }
    >
      <UsageCard plans={plans} />
    </Popover>
  );
}

/** The person's plans as rings, right above their face on the rail. Nothing while no plan says its limits. */
export function RailUsage() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const plans = ownPlanLines(t, useAiAccounts(org.id).data, dir.agents, me.user.id);
  if (plans.length === 0) return null;
  const makers = byMaker(plans);
  const fits = makers.length <= MAX_RINGS;
  // Past the room: the tightest makers keep their rings, the last one counts the rest.
  const kept = fits
    ? makers
    : [...makers].sort((a, b) => stateOf(b.top.usage).used - stateOf(a.top.usage).used).slice(0, MAX_RINGS - 1);
  const rest = makers.filter((m) => !kept.includes(m)).flatMap((m) => m.group);
  return (
    <>
      {makers
        .filter((m) => kept.includes(m))
        .map((m) => (
          <RingButton
            key={m.top.logo}
            plans={m.group}
            windows={ringWindows(m.top.usage)}
            logo={m.top.logo}
            level={stateOf(m.top.usage).level}
          />
        ))}
      {rest.length > 0 && (
        <RingButton
          plans={rest}
          windows={[]}
          logo={null}
          count={rest.length}
          level={rest.reduce<PlanLevel>((l, p) => {
            const s = stateOf(p.usage).level;
            const rank: PlanLevel[] = ["ok", "almost", "critical", "limited"];
            return rank.indexOf(s) > rank.indexOf(l) ? s : l;
          }, "ok")}
        />
      )}
    </>
  );
}
