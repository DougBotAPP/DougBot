import type { ChannelMember } from "@dougbot/client";
import { everyoneSuggestion } from "@dougbot/client/lib/everyone";
import { createMentionSearch } from "@dougbot/client/lib/mention-options";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Avatar, type ComposerSuggestion, Icon } from "@dougbot/ui";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "./useDirectory";

/**
 * "@" suggestions: the channel's members first (people and agents), then the
 * rest of the workspace. Agents outside the channel say so (`note`).
 * Without `members` (an issue) or in a DM (no channel to be in), everyone is one list with no note.
 * `kind`: a channel's or a DM's (`mentionReaches`).
 * `everyone`: the person may mention everyone here (`offersEveryone`), so `@todos`, in their language, comes first.
 */
export function useMentionSearch(members?: ChannelMember[], kind: "channel" | "dm" = "channel", everyone = false) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  return useMemo(() => {
    const sections = Boolean(members) && kind === "channel";
    let search: ReturnType<typeof createMentionSearch> | undefined;
    // Reuse avatars and translated labels only for the previous page of this directory.
    let previous: Map<string, ComposerSuggestion> | undefined;
    return (query: string): ComposerSuggestion[] => {
      search ??= createMentionSearch({
        agents: dir.agents,
        people: dir.members,
        meId: me.user.id,
        kind,
        agentLabel: shownName,
        limit: 100,
        members: members ? new Set(members.map((m) => `${m.type}:${m.id}`)) : null,
      });
      const here = t("mentions.inChannel");
      const rest = t("mentions.inWorkspace");
      const page = new Map<string, ComposerSuggestion>();
      const listed = search(query).map(({ key, id, type, handle, name, role, inChannel }) => {
        const agent = type === "agent";
        const row = previous?.get(key) ?? {
          key,
          insert: handle,
          label: agent ? shownName(name) : name,
          description: role ? `@${handle} · ${t("issues.agentRole", { role })}` : `@${handle}`,
          leading: agent ? (
            <AgentAvatar agentId={id} size="sm" name={name} />
          ) : (
            <Avatar kind="person" size="sm" name={name} imageUrl={dir.memberById.get(id)?.image} />
          ),
          note: agent && sections && !inChannel ? t("mentions.notInChannel") : undefined,
          group: sections ? (inChannel ? here : rest) : undefined,
        };
        page.set(key, row);
        return row;
      });
      previous = page;
      const word = everyone ? everyoneSuggestion(query, i18n.language) : null;
      if (!word) return listed;
      const everyoneRow: ComposerSuggestion = {
        key: "everyone",
        insert: word,
        label: `@${word}`,
        description: t("mentions.everyone"),
        leading: <Icon name="members" size={16} />,
        group: sections ? here : undefined,
      };
      return [everyoneRow, ...listed];
    };
  }, [dir, members, kind, me.user.id, t, everyone, i18n.language]);
}
