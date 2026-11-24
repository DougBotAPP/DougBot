import { createsRoutinesFor } from "@dougbot/client/lib/audience";
import { isPersonal, modeKey } from "@dougbot/client/lib/workspace-mode";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import type { CreatePanel, CreateTile } from "@/ui/FloatingTabBar";
import { router } from "@/ui/navigation";
import { useCreateAgent } from "../agents/elsewhere";
import { useDirectory } from "../shared/hooks";
import { type CreateItem, createItems } from "./logic";
import { CREATE_LOOK } from "./NewScreen";

/** What the tab bar's Create panel offers after a conversation, in this order, the first three this person may start. */
const QUICK: readonly CreateItem[] = ["task", "routine", "channel", "agent"];

/**
 * The tab bar's "+" (docs/adr/doug-0060-animations.md, addendum 2026-11-24): a conversation first, opening "New" (its
 * "Para:" field and everything else to start), then up to three things this person may start, with the words and
 * colors of "New"'s own rows, so the panel and the sheet read as one.
 */
export function useCreatePanel(): CreatePanel {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory();
  const createAgent = useCreateAgent();
  const createsRoutines = dir.agents.some((a) => createsRoutinesFor(a));
  const allowed = createItems(org, { createsRoutines });
  const key = allowed.join();
  return useMemo(() => {
    const spec: Partial<Record<CreateItem, Omit<CreateTile, "key" | "icon" | "color">>> = {
      task: { label: t("mobile.agent.task"), sub: t("mobile.new.taskHint"), onPress: () => router.push("/issues/new") },
      routine: {
        label: t("routines.panel.eyebrow"),
        sub: t("mobile.new.routineHint"),
        onPress: () => router.push("/routines/new"),
      },
      channel: {
        label: isPersonal(org) ? t("mobile.new.channelPersonal") : t("missions.new.channel"),
        sub: t(modeKey(org, "mobile.chats.newChannelHint")),
        onPress: () => router.push("/new-channel"),
      },
      agent: { label: t("missions.new.agent"), sub: t("mobile.new.agentHint"), onPress: () => createAgent() },
    };
    const quick = QUICK.filter((item) => key.split(",").includes(item))
      .slice(0, 3)
      .flatMap((item) => {
        const s = spec[item];
        const look = CREATE_LOOK[item as Exclude<CreateItem, "invite">];
        return s ? [{ key: item, ...s, ...look }] : [];
      });
    const chat: CreateTile = {
      key: "chat",
      label: t("mobile.new.chatShort"),
      sub: t("mobile.new.chatHint"),
      icon: "chat",
      color: "teal",
      onPress: () => router.push("/new"),
    };
    return {
      title: t("mobile.new.create"),
      openLabel: t("mobile.vidro.new"),
      closeLabel: t("mobile.common.close"),
      tiles: [chat, ...quick],
    };
  }, [t, org, key, createAgent]);
}
