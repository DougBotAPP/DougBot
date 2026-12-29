import {
  type OrgSummary,
  useAiAccounts,
  useCredentials,
  useMediaOverview,
  usePlanUsage,
  useWallet,
} from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import {
  apiBudgetLevel,
  apiSpendSummary,
  buildRailUsageRows,
  worseLevel,
  worstRowLevel,
} from "@dougbot/client/lib/rail-usage";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useMediaOn } from "../media-gen/logic";
import { useDirectory, useMeId, useNow } from "../shared/hooks";
import { useWalletOn } from "../wallet/hooks";

const CLOCK_MS = 30_000;
const EMPTY_CREDENTIALS: never[] = [];
const EMPTY_ACCOUNTS: never[] = [];

/**
 * Connected AIs' usage summary on the phone (same data model as the web's `RailUsage`): every connected plan account,
 * personal plan and API key, workspace API spend, credits balance, and the tightest warning level across all of them.
 */
export function useConnectedUsage(orgId: string, org: OrgSummary | null) {
  const { t } = useTranslation();
  const now = useNow(CLOCK_MS);
  const dir = useDirectory();
  const meId = useMeId() ?? "";
  const planUsage = usePlanUsage(orgId);
  const mine = useAiAccounts(orgId);
  const keys = useCredentials(orgId, Boolean(org && can(org, "manage_credentials"))).data;
  const walletOn = useWalletOn();
  const wallet = useWallet(orgId, walletOn).data;
  const mediaOn = useMediaOn() && !walletOn;
  const media = useMediaOverview(orgId, mediaOn).data;

  const rows = useMemo(
    () =>
      buildRailUsageRows({
        t,
        planUsage: planUsage.data,
        mine: mine.data,
        agents: dir.agents,
        meUserId: meId,
        credentials: keys ?? EMPTY_CREDENTIALS,
      }),
    [t, planUsage.data, mine.data, dir.agents, meId, keys],
  );

  const apiSummary = useMemo(() => apiSpendSummary(planUsage.data), [planUsage.data]);

  const credits = walletOn
    ? wallet?.available && wallet.balance !== null
      ? wallet.balance
      : null
    : mediaOn && media
      ? media.balance
      : null;
  const creditsName = walletOn ? t("wallet.title") : t("shell.media");
  const levelNow = rows.length > 0 ? now : 0;
  const level = useMemo(
    () => worseLevel(rows.length > 0 ? worstRowLevel(rows, levelNow) : "ok", apiBudgetLevel(apiSummary)),
    [rows, apiSummary, levelNow],
  );
  const hasAny = rows.length > 0 || apiSummary !== null || credits !== null;
  const isLoading = planUsage.isLoading || mine.isLoading;
  const mineAccounts = mine.data?.accounts ?? EMPTY_ACCOUNTS;

  return useMemo(
    () => ({
      rows,
      apiSummary,
      credits,
      creditsName,
      walletOn,
      level,
      hasAny,
      isLoading,
      mineAccounts,
      now,
    }),
    [rows, apiSummary, credits, creditsName, walletOn, level, hasAny, isLoading, mineAccounts, now],
  );
}
