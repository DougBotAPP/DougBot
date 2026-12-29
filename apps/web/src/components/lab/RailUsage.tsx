/*
 * The connected AIs' usage on the lab's rail: one icon, whatever is connected (the owner, 17 December 2026), with a dot
 * in the tightest item's level when something runs low. Hovering opens the card with every account, window, model quota,
 * API spend and credits, plus a shortcut to Configurações › IA e uso; clicking navigates directly there. Nothing shows
 * while nothing is connected.
 */
import { useAiAccounts, useCredentials, useMediaOverview, usePlanUsage, useWallet } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { Icon, Popover, useHoverCard, useNow } from "@dougbot/ui";
import { planWindows } from "@dougbot/ui/plan-state";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useDirectory } from "@/hooks/useDirectory";
import { useAfterBoot } from "@/lib/after-boot";
import { planMeterText } from "@/lib/plan-usage";
import { useOrg } from "../org-context";
import { useMediaOn } from "../sidebar-setup-hooks";
import { useWalletOn } from "../wallet/wallet-links";
import { RailCaption } from "./RailLabel";
import {
  apiBudgetLevel,
  apiSpendSummary,
  buildRailUsageRows,
  hasModelLimits,
  leftOf,
  resetIn,
  worseLevel,
  worstRowLevel,
} from "./rail-usage-model";

const LazyRailUsageCard = lazy(() => import("./RailUsageCard").then((m) => ({ default: m.RailUsageCard })));

/** As long as the lab's hover cards wait before opening. */
const OPEN_MS = 250;
const CLOCK_MS = 30_000;

/** The usage button on the lab's rail above Configurações: the icon alone, its card on hover. */
export function RailUsage(props: { side?: "top" | "left" | "right"; names?: boolean }) {
  const ready = useAfterBoot();
  if (!ready) return null;
  return <RailUsageInner {...props} />;
}

function RailUsageInner({ side = "left", names = false }: { side?: "top" | "left" | "right"; names?: boolean }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const navigate = useNavigate();
  const api = useApi();
  const hover = useHoverCard(OPEN_MS);
  const [focused, setFocused] = useState(false);
  const active = Boolean(hover.open) || focused;
  const dir = useDirectory(org.id);
  const now = useNow(active ? CLOCK_MS : false);

  const planUsage = usePlanUsage(org.id);
  const ai = useAiAccounts(org.id);
  const keys = useCredentials(org.id, can(org, "manage_credentials")).data;
  const walletOn = useWalletOn();
  const wallet = useWallet(org.id, walletOn).data;
  const mediaOn = useMediaOn() && !walletOn;
  const media = useMediaOverview(org.id, mediaOn).data;

  const rows = buildRailUsageRows({
    t,
    planUsage: planUsage.data,
    mine: ai.data,
    agents: dir.agents,
    meUserId: me.user.id,
    credentials: keys ?? [],
  });
  const apiSummary = apiSpendSummary(planUsage.data);
  const credits = walletOn
    ? wallet?.available && wallet.balance !== null
      ? wallet.balance
      : null
    : mediaOn && media
      ? media.balance
      : null;
  const creditsName = walletOn ? t("wallet.title") : t("shell.media");

  // Looking at the card: refresh live account usage (delivered via `machine.updated`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once each time it opens
  useEffect(() => {
    if (hover.open && rows.length > 0) void api.machines.refreshAccountUsage(org.id).catch(() => undefined);
  }, [hover.open]);

  const plansSummary = useMemo(() => {
    if (rows.length === 0) return "";
    const text = planMeterText(t, i18n.language, new Date(now));
    return t("lab.aiUsageOf", {
      plans: rows
        .map((r) => {
          const left = r.usage
            ? planWindows(r.usage, now).map((w) => {
                const reset = resetIn(t, w.resetsAt, now);
                const pct = t("lab.aiUsageLeft", { percent: leftOf(w.used) });
                return reset ? `${text.window(w)} ${pct} (${reset})` : `${text.window(w)} ${pct}`;
              })
            : [];
          return [
            r.name,
            ...(left.length
              ? left
              : [
                  r.apiKey
                    ? t("lab.aiUsageNoReading")
                    : r.usage?.limited || hasModelLimits(r.usage, r.provider, now)
                      ? text.limited(null)
                      : t("lab.aiUsageNoLimit"),
                ]),
          ].join(", ");
        })
        .join(", "),
    });
  }, [rows, now, t, i18n.language]);

  if (rows.length === 0 && apiSummary === null && credits === null) return null;

  const openDetails = () =>
    void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "usage" } });

  const level = worseLevel(worstRowLevel(rows, now), apiBudgetLevel(apiSummary));
  const label =
    rows.length > 0
      ? `${t("lab.usage")} · ${plansSummary}`
      : apiSummary !== null
        ? `${t("lab.usage")} · ${t("usageViews.api.title")}`
        : t("lab.usage");

  return (
    <Popover
      hover={hover}
      side={side}
      align="end"
      sideOffset={12}
      label={t("lab.aiUsage")}
      className="lab-usage__card"
      trigger={
        <button
          type="button"
          className="lab-rail__button lab-rail-usage"
          data-level={level}
          aria-label={label}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onClick={(e) => {
            e.preventDefault();
            hover.close();
            openDetails();
          }}
        >
          <Icon name="chart" />
          {names && <RailCaption>{t("lab.usage")}</RailCaption>}
          {level !== "ok" && <span className="lab-rail-usage__dot" data-level={level} aria-hidden="true" />}
        </button>
      }
    >
      {hover.open ? (
        <Suspense fallback={null}>
          <LazyRailUsageCard
            rows={rows}
            apiSummary={apiSummary}
            credits={credits}
            creditsName={creditsName}
            walletOn={walletOn}
            onOpenDetails={() => {
              hover.close();
              openDetails();
            }}
          />
        </Suspense>
      ) : null}
    </Popover>
  );
}
