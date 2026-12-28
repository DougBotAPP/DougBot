import { keys, useApi } from "@dougbot/client";
import { summaryParts } from "@dougbot/client/lib/missions";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ActivityIndicator } from "react-native";
import { Text } from "@/ui";
import { useColors, useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { Tile } from "../shared/parts";

export interface MissionSummaryViewProps {
  missionId: string;
}

/** Lazily loaded /summary view of a mission (only for me), in the web card's lines. */
export function MissionSummarySheet({ missionId }: MissionSummaryViewProps) {
  const { t } = useTranslation();
  const api = useApi();
  const orgId = useOrgId();
  const c = useColors();
  const summary = useQuery({
    queryKey: keys.missionPart(orgId, missionId, "summary"),
    queryFn: () => api.missions.summary(orgId, missionId),
    staleTime: 0,
  });
  return (
    <>
      <SheetTitle leading={<Tile icon="sparkle" />} title={t("mobile.plus.summary")} />
      {summary.isError ? (
        <Text tone="muted">{t("mobile.app.failed")}</Text>
      ) : !summary.data ? (
        <ActivityIndicator color={c.muted} />
      ) : (
        <Text variant="body" tone="ink2">
          {summaryParts(summary.data)
            .map((p) => t(`missions.summary.${p.key}`, { count: p.count, total: p.total ?? 0 }))
            .join("\n")}
        </Text>
      )}
    </>
  );
}
