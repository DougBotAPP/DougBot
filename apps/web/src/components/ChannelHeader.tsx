import type { Agent, Channel, Member } from "@dougbot/client";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ChannelPinsButton } from "@/components/ChannelPins";
import { QueueButton } from "@/components/ComputerQueue";
import { ConversationPill } from "@/components/ConversationPill";
import { useChannelMenu } from "@/components/entity-menus";
import { NavToggle } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { ChannelPhoto } from "@/components/ProfilePhoto";
import { HeaderSearch } from "@/components/search/HeaderSearch";
import { ChannelThreadsButton } from "@/components/threads/ThreadLines";
import { entityMenu } from "@/lib/entity-menu";
import "./channel-header.css";

/**
 * A channel's header, as Discord's: `#` and the name, the topic beside it while it fits whole, then icon buttons
 * (threads with their count, pins, the channel's settings, members) and the workspace search's icon.
 */
export function ChannelHeader({
  channel,
  isMember,
  queueMachine,
  people,
  agents,
  onDetails,
  onSearch,
  searching,
  membersOpen,
  onMembers,
}: {
  channel: Channel;
  isMember: boolean;
  /** The computer the channel's agents share: who waits in line for it shows first. */
  queueMachine: string | null;
  people: Member[];
  agents: Agent[];
  /** The cog: the channel's details dialog (description, members, archive…). */
  onDetails: () => void;
  /** Enter in the search: its results in the panel. */
  onSearch: () => void;
  /** Its results are showing: the search stays open. */
  searching: boolean;
  /** The members column (a sheet on a phone) is showing. */
  membersOpen: boolean;
  onMembers: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { me } = useOrg();
  const channelEntries = useChannelMenu();
  // The mock's header (docs/adr/doug-0055-redesign-vidro.md): two of its agents' faces, and who is in it under the
  // name ("Rosa, Sony, Doug, você e Bruno"), the agents first; the topic is the name's tooltip and the details'.
  const faces = channel.icon ? [] : agents.slice(0, 2);
  const names = [
    ...agents.map((a) => shownName(a.name)),
    ...people.map((p) => (p.userId === me.user.id ? t("common.you") : p.name)),
  ];
  const shownNames = names.length > 5 ? [...names.slice(0, 4), `+${names.length - 4}`] : names;
  const who = names.length
    ? new Intl.ListFormat(i18n.language, { style: "long", type: "conjunction" }).format(shownNames)
    : null;
  const settings = t("shell.sidebarMenu.channelSettings");
  const total = people.length + agents.length;
  return (
    <header className="channel__header">
      <NavToggle />
      <div className="ac-actline channel__line">
        <div className="channel__head-text" {...entityMenu(() => channelEntries(channel))}>
          {faces.length > 0 && (
            <span className="channel__faces" aria-hidden="true">
              {faces.map((a) => (
                <AgentAvatar key={a.id} agentId={a.id} name={shownName(a.name)} size="sm" />
              ))}
            </span>
          )}
          <h1
            className="channel__title"
            title={
              [channel.displayName ? `#${channel.name}` : null, channel.topic].filter(Boolean).join(" · ") || undefined
            }
          >
            {channel.icon ? (
              <ChannelPhoto icon={channel.icon} size={20} className="channel__title-photo" />
            ) : (
              faces.length === 0 && <Icon name="channel" className="channel__title-hash" />
            )}
            <span>{channelTitle(channel)}</span>
          </h1>
          {who ? (
            <span className="channel__topic channel__who">
              <span>{who}</span>
            </span>
          ) : (
            channel.topic && (
              <span className="channel__topic">
                <span>{channel.topic}</span>
              </span>
            )
          )}
        </div>
        <div className="channel__acts">
          <QueueButton machineId={queueMachine} />
          {isMember && <ChannelThreadsButton channelId={channel.id} channelName={channel.name} />}
          {isMember && <ChannelPinsButton channelId={channel.id} channelName={channel.name} />}
          <button
            type="button"
            className="ac-btn ac-btn--ghost ac-btn--icon channel__icon channel__cog"
            aria-label={settings}
            title={settings}
            onClick={onDetails}
          >
            <Icon name="cog" />
          </button>
          {total > 0 && (
            <button
              type="button"
              className="ac-btn ac-btn--ghost ac-btn--icon channel__icon channel__members-toggle"
              aria-label={t("channel.membersButton", { count: total })}
              aria-pressed={membersOpen}
              title={t(membersOpen ? "channel.header.hideMembers" : "channel.header.showMembers")}
              onClick={onMembers}
            >
              <Icon name="members" />
            </button>
          )}
          {isMember && <HeaderSearch channelId={channel.id} onOpen={onSearch} searching={searching} />}
          {/* New session and "···" (docs/adr/doug-0055-redesign-vidro.md); the voice room is the composer's waveform. */}
          {isMember && <ConversationPill channelId={channel.id} />}
        </div>
      </div>
    </header>
  );
}
