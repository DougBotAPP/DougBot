import {
  type AiLimit,
  type Channel,
  type OrgSummary,
  useAiLimits,
  useChannels,
  usePrefetchMessages,
} from "@dougbot/client";
import { WORK_TICK_MS } from "@dougbot/client/lib/agent-work";
import { memo, type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { useConvoPreview, useTheme } from "@/ui";
import { usePane } from "@/ui/pane";
import { useTextScale } from "@/ui/text-scale";
import { useReducedMotion } from "@/ui/theme";
import { type Directory, useColors, useDirectory, useNow, useWhen } from "../shared/hooks";
import { usePresenceOf } from "../status/hooks";
import { type ChatsRowEnv, ChatsRowEnvContext } from "./row-env";

const NO_LIMITS: readonly AiLimit[] = [];

/**
 * Reusable hoisted environment provider for any screen rendering `<ConversationRowView>` lists
 * (`ConversationListScreen`, `FoldList`, `MissionsScreen`): subscribes once to workspace queries, presence, clock,
 * and channel index instead of mounting per-row standalone hooks and rebuilding `Map(channels)` per row.
 */
export const ChatsRowEnvHost = memo(function ChatsRowEnvHost({
  children,
  org: orgProp,
  dir: dirProp,
  allChannels: allChannelsProp,
  aiLimits: aiLimitsProp,
}: {
  children: ReactNode;
  org?: OrgSummary | null;
  dir?: Directory;
  allChannels?: readonly Channel[] | undefined;
  aiLimits?: readonly AiLimit[];
}) {
  const { org: ctxOrg } = useOrg();
  const org = orgProp !== undefined ? orgProp : (ctxOrg ?? null);
  const orgId = org?.id ?? "";
  const ctxDir = useDirectory();
  const dir = dirProp ?? ctxDir;
  const { t, i18n } = useTranslation();
  const colors = useColors();
  const { scheme } = useTheme();
  const reduced = useReducedMotion();
  const { fontScale } = usePane();
  const appScale = useTextScale();
  const when = useWhen();
  const presenceOf = usePresenceOf();
  const now = useNow(WORK_TICK_MS);
  const preview = useConvoPreview();
  const prefetch = usePrefetchMessages(orgId);
  const channelsQuery = useChannels(allChannelsProp === undefined ? orgId : "");
  const allChannels = allChannelsProp !== undefined ? allChannelsProp : channelsQuery.data;
  const channelById = useMemo(() => new Map((allChannels ?? []).map((ch) => [ch.id, ch])), [allChannels]);
  const aiLimitsQuery = useAiLimits(orgId, aiLimitsProp === undefined && Boolean(orgId));
  const aiLimits = aiLimitsProp !== undefined ? aiLimitsProp : (aiLimitsQuery.data?.alerts ?? NO_LIMITS);
  const env = useMemo<ChatsRowEnv>(
    () => ({
      org,
      dir,
      presenceOf,
      when,
      channelById,
      now,
      aiLimits,
      prefetch,
      t,
      language: i18n.language,
      colors,
      scheme,
      preview,
      fontScale,
      appScale,
      reduced,
    }),
    [
      org,
      dir,
      presenceOf,
      when,
      channelById,
      now,
      aiLimits,
      prefetch,
      t,
      i18n.language,
      colors,
      scheme,
      preview,
      fontScale,
      appScale,
      reduced,
    ],
  );
  return <ChatsRowEnvContext.Provider value={env}>{children}</ChatsRowEnvContext.Provider>;
});
