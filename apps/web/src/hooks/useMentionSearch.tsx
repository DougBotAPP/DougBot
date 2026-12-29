import type { ChannelMember } from "@dougbot/client";
import { canTalk } from "@dougbot/client/lib/audience";
import { everyoneSuggestion } from "@dougbot/client/lib/everyone";
import { mentionReaches } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Avatar, type ComposerSuggestion, Icon } from "@dougbot/ui";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "./useDirectory";

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

// The list scrolls (`.ac-suggest` has a max height), so every member is reachable, not only the first few.
const LIMIT = 100;

interface MentionCandidate {
  kind: "agent" | "person";
  id: string;
  rawName: string;
  image?: string | null;
  key: string;
  insert: string;
  label: string;
  description: string;
  note?: string;
  inChannel: boolean;
  foldedName: string;
  foldedHandle: string;
  hay: string;
}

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
  const sections = Boolean(members) && kind === "channel";

  // Pre-fold and pre-sort candidates once per directory/channel change so typing `@` never runs O((A+M)*M) `.some()`,
  // ~1,000 `normalize("NFD")` calls, `localeCompare`, or JSX element construction for filtered-out rows.
  const candidates = useMemo<MentionCandidate[]>(() => {
    const memberKeys = members ? new Set(members.map((m) => `${m.type}:${m.id}`)) : null;
    const isHere = (type: "person" | "agent", id: string) => !memberKeys || memberKeys.has(`${type}:${id}`);
    const out: MentionCandidate[] = [];
    // Agents that don't answer me aren't offered (the server would skip them anyway).
    for (const a of dir.agents) {
      if (!canTalk(a)) continue;
      const here = isHere("agent", a.id) || mentionReaches(a, kind);
      const foldedName = fold(a.name);
      const foldedHandle = fold(a.handle);
      out.push({
        kind: "agent",
        id: a.id,
        rawName: a.name,
        key: `agent:${a.id}`,
        insert: a.handle,
        label: shownName(a.name),
        description: [`@${a.handle}`, a.role ? t("issues.agentRole", { role: a.role }) : null]
          .filter(Boolean)
          .join(" · "),
        note: here || !sections ? undefined : t("mentions.notInChannel"),
        inChannel: here,
        foldedName,
        foldedHandle,
        hay: `${foldedName} ${foldedHandle}`,
      });
    }
    for (const m of dir.members) {
      if (m.userId === me.user.id) continue;
      const handle = m.handle;
      const foldedName = fold(m.name);
      const foldedHandle = fold(handle);
      out.push({
        kind: "person",
        id: m.userId,
        rawName: m.name,
        image: m.image,
        key: `person:${m.userId}`,
        insert: handle,
        label: m.name,
        description: `@${handle}`,
        inChannel: isHere("person", m.userId),
        foldedName,
        foldedHandle,
        hay: `${foldedName} ${foldedHandle} ${fold(m.email)}`,
      });
    }
    // Pre-sort by (inChannel desc, label asc): filtering can partition into 4 prefix/substring buckets in one O(N) pass
    // while keeping identical order to `(b.inChannel - a.inChannel) || (a.rank - b.rank) || a.label.localeCompare(b.label)`.
    out.sort((a, b) => Number(b.inChannel) - Number(a.inChannel) || a.label.localeCompare(b.label));
    return out;
  }, [dir, members, kind, sections, me.user.id, t]);

  return useCallback(
    (query: string): ComposerSuggestion[] => {
      const q = fold(query);
      let picked: MentionCandidate[];
      if (!q) {
        picked = candidates.slice(0, LIMIT);
      } else {
        const inPrefix: MentionCandidate[] = [];
        const inSub: MentionCandidate[] = [];
        const outPrefix: MentionCandidate[] = [];
        const outSub: MentionCandidate[] = [];
        for (const c of candidates) {
          if (!c.hay.includes(q)) continue;
          const prefix = c.foldedName.startsWith(q) || c.foldedHandle.startsWith(q);
          if (c.inChannel) {
            if (prefix) inPrefix.push(c);
            else inSub.push(c);
          } else if (prefix) {
            outPrefix.push(c);
          } else {
            outSub.push(c);
          }
        }
        picked = [];
        for (const bucket of [inPrefix, inSub, outPrefix, outSub]) {
          const room = LIMIT - picked.length;
          if (room <= 0) break;
          if (bucket.length <= room) picked.push(...bucket);
          else picked.push(...bucket.slice(0, room));
        }
      }
      const here = t("mentions.inChannel");
      const rest = t("mentions.inWorkspace");
      // Build avatar JSX only for the sliced results and keep dropdown faces static (`state="idle"`).
      const listed: ComposerSuggestion[] = picked.map((c) => ({
        key: c.key,
        insert: c.insert,
        label: c.label,
        description: c.description,
        note: c.note,
        leading:
          c.kind === "agent" ? (
            <AgentAvatar agentId={c.id} size="sm" name={c.rawName} state="idle" />
          ) : (
            <Avatar kind="person" size="sm" name={c.label} imageUrl={c.image} />
          ),
        group: sections ? (c.inChannel ? here : rest) : undefined,
      }));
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
    },
    [candidates, sections, t, everyone, i18n.language],
  );
}
