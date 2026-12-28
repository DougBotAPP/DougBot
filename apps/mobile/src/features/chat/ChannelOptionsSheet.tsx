import { useChannelCategories, useChannels, usePins } from "@dougbot/client";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { router } from "@/ui/navigation";
import { useCallAction } from "../call/CallButton";
import { useMovesChannel } from "../categories/CategoryScreens";
import { categoryHrefs } from "../categories/logic";
import { usePhoneDeliveryKit } from "../files/DeliveryKit";
import { AgentFace } from "../shared/Face";
import { useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { type ActionItem, ActionList } from "../shared/parts";
import { type QuickTile, QuickTiles } from "../shared/QuickTiles";
import { useSheet } from "../shared/SheetHost";

export interface ChannelOptionsProps {
  /** "Sessões anteriores" (Nova sessão, docs/adr/doug-0057-redesign-vidro-celular.md). */
  onSessions?: (() => void) | undefined;
  /** "Me ligue" and "Ligar para alguém": Doug calls by phone (the redesign's phone calls). */
  onPhoneCall?: ((mode: "me" | "someone") => void) | undefined;
  channelId: string;
  title: string;
  subtitle?: string;
  leading: ReactNode;
  /** An agent's DM: "Perfil". */
  agentId?: string | null;
  /** Under the title: a person's status in a DM with them (ADR 0084). */
  about?: ReactNode;
  onPins: () => void;
  /** A channel: who is in it (and, for admins, adding and removing). */
  onMembers?: (() => void) | undefined;
  /** A DM: searching it (its header keeps the room for the name and the agent's own buttons). */
  onSearch?: (() => void) | undefined;
  /** Calls are offered here (the header's call button): "Ligar" leads the tiles. */
  callable?: boolean;
}

/** Lazily loaded ⋯ sheet of a channel or a DM. */
export function ChannelOptionsSheet({
  channelId,
  title,
  subtitle,
  leading,
  agentId,
  about,
  onPins,
  onMembers,
  onSearch,
  callable = false,
  onSessions,
  onPhoneCall,
}: ChannelOptionsProps) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const sheet = useSheet();
  const pins = usePins(orgId, channelId);
  const count = pins.data?.length ?? 0;
  const call = useCallAction(channelId, title, agentId);
  // A channel's sidebar category (ADR 0080), for whoever may move it.
  const moves = useMovesChannel(channelId);
  const channel = useChannels(orgId).data?.find((c) => c.id === channelId);
  const categories = useChannelCategories(orgId);
  const categoryName = channel?.categoryId
    ? categories.data?.find((c) => c.id === channel.categoryId)?.name
    : undefined;
  // What a conversation does most, as "Tudo"'s tiles: calling, finding, who is in, what is pinned, who it is.
  const tiles: QuickTile[] = [
    ...(callable
      ? [
          {
            key: "call",
            icon: "handset" as const,
            label: t("mobile.chat.call"),
            accent: true,
            onPress: () => sheet.close(call.run),
          },
        ]
      : []),
    ...(onSearch
      ? [{ key: "search", icon: "search" as const, label: t("mobile.homeTools.searchTile"), onPress: onSearch }]
      : []),
    ...(onMembers ? [{ key: "members", icon: "members" as const, label: t("shell.members"), onPress: onMembers }] : []),
    { key: "pins", icon: "pin" as const, label: t("mobile.pins.title"), count, onPress: onPins },
    ...(agentId
      ? [
          {
            key: "profile",
            leading: <AgentFace agentId={agentId} size={26} live={false} />,
            label: t("mobile.chat.profile"),
            onPress: () => {
              sheet.close();
              router.push(`/agent/${agentId}`);
            },
          },
        ]
      : []),
  ];
  // Every approved delivery of the conversation, in order (docs/adr/doug-0195-delivery-kit.md).
  const kit = usePhoneDeliveryKit(channelId);
  const rest: ActionItem[] = [
    ...(kit.count > 0
      ? [
          {
            key: "deliveryKit",
            icon: "download" as const,
            label: t("deliveryKit.downloadCount", { count: kit.count }),
            hint: t("deliveryKit.order"),
            onPress: () => sheet.close(() => void kit.run()),
          },
        ]
      : []),
    ...(onSessions
      ? [
          {
            key: "sessions",
            icon: "clock" as const,
            label: t("mobile.vidro.chat.earlierSessions"),
            onPress: onSessions,
          },
        ]
      : []),
    ...(onPhoneCall
      ? [
          {
            key: "callMe",
            icon: "phone" as const,
            label: t("mobile.vidro.chat.callMe"),
            onPress: () => sheet.close(() => onPhoneCall("me")),
          },
          {
            key: "callSomeone",
            icon: "handset" as const,
            label: t("mobile.vidro.chat.callSomeone"),
            onPress: () => sheet.close(() => onPhoneCall("someone")),
          },
        ]
      : []),
    ...(onMembers && moves
      ? [
          {
            key: "category",
            icon: "list" as const,
            label: t("channelCategories.category"),
            hint: categoryName ?? t("channelCategories.noCategory"),
            onPress: () => {
              sheet.close();
              router.push(categoryHrefs.pick(channelId));
            },
          },
        ]
      : []),
  ];
  return (
    <>
      <SheetTitle leading={leading} title={title} {...(subtitle ? { subtitle } : {})} />
      {about}
      <QuickTiles items={tiles} />
      {rest.length > 0 ? <ActionList items={rest} /> : null}
    </>
  );
}
