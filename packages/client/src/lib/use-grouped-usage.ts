import { useMemo } from "react";
import { useAiAccounts } from "../api/feature-queries";
import { usePlanUsage } from "../api/queries";
import { groupUsageAccounts } from "./plan-usage";

/** Keep the account list across clock ticks. Consumers still evaluate resets against the live clock. */
export function useGroupedUsage(orgId: string) {
  const usage = usePlanUsage(orgId);
  const mine = useAiAccounts(orgId);
  const data = useMemo(
    () =>
      usage.data && {
        ...usage.data,
        accounts: groupUsageAccounts(usage.data.accounts, mine.data),
      },
    [usage.data, mine.data],
  );
  return { usage, mine, data };
}
