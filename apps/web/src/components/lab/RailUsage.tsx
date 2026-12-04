/*
 * The person's AI usage on the lab's rail (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): one button, above
 * Configurações (the owner, 27 November 2026: a ring per AI crowded the rail). A chart icon with a dot of the tightest
 * AI's colour when one runs low (amber under 30% left, red under 10% left or at the limit, `ringLevel`); resting the
 * pointer on it opens the lab's card with every AI the person and their workspace connected (each window's bar of what
 * is left, its pace and when it renews; an AI that tells no windows says so) and Doug Wallet's credits where the
 * server has the wallet (the Mídia credits on a server from before it); a click opens Configurações › Uso. Nothing shows while nothing is connected.
 */
import type { Credential, PlanUsage } from "@dougbot/client";
import { useAiAccounts, useCredentials, useMediaOverview, useWallet } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { providerLabel } from "@dougbot/client/lib/providers";
import { Icon, type PlanLevel, Popover, ProviderLogo, planState, planWindows, useHoverCard } from "@dougbot/ui";
import { markOf } from "@dougbot/ui/brand/marks";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useDirectory } from "@/hooks/useDirectory";
import { connectedPlanLines, planMeterText } from "@/lib/plan-usage";
import { useOrg } from "../org-context";
import { useMediaOn } from "../SidebarSetup";
import { useWalletOn } from "../wallet/wallet-links";

/** As long as the lab's hover cards wait before opening. */
const OPEN_MS = 250;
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

/** What is left of a row's tightest window; 100 for one that tells none. */
function rowLeft(row: AiRow): number {
  if (!row.usage) return 100;
  const { state, used } = planState(row.usage);
  return state === "limited" ? 0 : leftOf(used);
}

/** One maker's AIs (the lab's ring): its tightest row that tells windows sets its level. */
interface Ring {
  rows: AiRow[];
}
const ringRow = (ring: Ring): AiRow => {
  const read = ring.rows.filter((r) => windowsOf(r).length > 0);
  return (read.length > 0 ? read : ring.rows).reduce((a, b) => (rowLeft(b) < rowLeft(a) ? b : a));
};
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

/** The worst of the AIs' states, for the one button's dot: what is tightest (ok when all have room). */
const RANK: PlanLevel[] = ["ok", "almost", "critical", "limited"];
function worstLevel(rows: readonly AiRow[]): PlanLevel {
  return byMaker(rows)
    .map(ringButtonLevel)
    .reduce<PlanLevel>((a, b) => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a), "ok");
}

/**
 * The person's usage as one button on the rail, above Configurações (the owner, 27 November 2026: the rings one per AI
 * crowded the rail): a chart icon, a dot of the tightest AI's colour when one runs low, and, on the pointer or a click,
 * the card with every AI connected and the Mídia credits. A click also opens Configurações › Uso. Nothing shows while
 * nothing is connected.
 */
export function RailUsage() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const navigate = useNavigate();
  const dir = useDirectory(org.id);
  const label = useRingLabel();
  const ai = useAiAccounts(org.id);
  const keys = useCredentials(org.id, can(org, "manage_credentials")).data;
  // The credits are Doug Wallet's where the server has it (the same view as the rail's balance, so the two never
  // disagree); the Mídia page's on a server from before the wallet.
  const walletOn = useWalletOn();
  const wallet = useWallet(org.id, walletOn).data;
  const mediaOn = useMediaOn() && !walletOn;
  const media = useMediaOverview(org.id, mediaOn).data;
  const rows: AiRow[] = [
    ...connectedPlanLines(t, ai.data, dir.agents, me.user.id).map((p) => ({ ...p, apiKey: false })),
    ...keyRows(keys ?? []),
  ];
  const credits = walletOn
    ? wallet?.available && wallet.balance !== null
      ? wallet.balance
      : null
    : mediaOn && media
      ? media.balance
      : null;
  const creditsName = walletOn ? t("wallet.title") : t("shell.media");
  if (rows.length === 0 && credits === null) return null;
  const level = rows.length > 0 ? worstLevel(rows) : "ok";
  const number = new Intl.NumberFormat(i18n.language);
  return (
    <RailCardButton
      ring={rows.length > 0}
      label={rows.length > 0 ? `${t("lab.usage")} · ${label(rows)}` : t("lab.usage")}
      className="lab-usage-one"
      level={level}
      card={
        <>
          {rows.length > 0 && <UsageCard rows={rows} />}
          {credits !== null && (
            <ul className="lab-usage__plans lab-usage__credits" aria-label={creditsName}>
              <li className="lab-usage__plan">
                <Icon name={walletOn ? "wallet" : "image"} size={16} />
                <span className="lab-usage__copy">
                  <strong className="lab-usage__name">{creditsName}</strong>
                  <span className="lab-usage__meta">{t("lab.aiUsageCredits")}</span>
                </span>
                <strong className="lab-usage__value">{number.format(credits)}</strong>
              </li>
            </ul>
          )}
        </>
      }
      onOpen={() => void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "usage" } })}
    >
      <Icon name="chart" />
      {level !== "ok" && <span className="lab-usage-one__dot" data-level={level} aria-hidden="true" />}
    </RailCardButton>
  );
}
