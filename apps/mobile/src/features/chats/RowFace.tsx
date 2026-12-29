import { useRoster } from "@dougbot/client";
import { groupFaces } from "@dougbot/client/lib/group-faces";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { memo, useMemo } from "react";
import { CONVO_AVATAR, DIRECT_AVATAR } from "@/ui";
import { AgentFace, Face } from "../shared/Face";
import { GroupPhoto } from "../shared/GroupPhoto";
import { type Directory, useDirectory, useOrgId } from "../shared/hooks";
import type { ConversationRow } from "./logic";
import { useChatsRowEnv } from "./row-env";

interface RowFaceProps {
  row: ConversationRow;
  live: boolean;
  /** An agent's body: at rest, at work, or dozing (waiting for its computer). */
  mode: "idle" | "run" | "sleep";
  /** It waits on you: its face asks. */
  asking: boolean;
}

/**
 * Structural comparator for `RowFace`: only the conversation's avatar identity and animation state affect the face,
 * so new messages updating `preview`, `at`, or `unread` on `row` skip re-rendering the avatar subtree.
 */
export function sameRowFaceProps(a: RowFaceProps, b: RowFaceProps): boolean {
  if (a.live !== b.live || a.mode !== b.mode || a.asking !== b.asking) return false;
  if (a.row === b.row) return true;
  if (a.row.kind !== b.row.kind) return false;
  if (a.row.kind === "dm" && b.row.kind === "dm") {
    return (
      a.row.with.type === b.row.with.type &&
      a.row.with.id === b.row.with.id &&
      (a.row.with.type !== "agent" || a.row.channelId === b.row.channelId)
    );
  }
  if (a.row.kind === "channel" && b.row.kind === "channel") {
    return a.row.channelId === b.row.channelId && a.row.icon === b.row.icon;
  }
  return true;
}

/**
 * A conversation's face on Conversas (the owner, 4 December 2026: no square behind it, as the web's list): an agent's
 * own body alone (moving while it works, asking while it waits on you) with its presence badge on its corner, ringed in
 * the page's color (rule 40); a person's photo with theirs; a group's photo or two of its faces, with none.
 */
export const RowFace = memo(function RowFace({ row, live, mode, asking }: RowFaceProps) {
  if (row.kind === "dm" && row.with.type === "agent")
    return (
      <AgentFace
        agentId={row.with.id}
        channelId={row.channelId || undefined}
        size={DIRECT_AVATAR}
        framed={false}
        mode={mode}
        {...(asking ? { estado: "pedindo" as const } : {})}
        live={live}
        presence
      />
    );
  if (row.kind === "dm") return <Face who={row.with} size={DIRECT_AVATAR} live={false} presence />;
  if (row.kind === "channel") return <ChannelFace channelId={row.channelId} icon={row.icon} size={CONVO_AVATAR} />;
  return null;
}, sameRowFaceProps);

/**
 * A group's face on its row (the redesign's `.pair`): its photo, else two of its agents, read from the group's roster;
 * the "#" tile while that loads and for a group with fewer than two agents. Also the search's results.
 */
export const ChannelFace = memo(function ChannelFace({
  channelId,
  icon,
  size,
}: {
  channelId: string | null;
  icon: string | null | undefined;
  size: number;
}) {
  const rowEnv = useChatsRowEnv();
  if (rowEnv) {
    return (
      <ChannelFaceCore orgId={rowEnv.org?.id ?? ""} dir={rowEnv.dir} channelId={channelId} icon={icon} size={size} />
    );
  }
  return <ChannelFaceStandalone channelId={channelId} icon={icon} size={size} />;
});

function ChannelFaceStandalone({
  channelId,
  icon,
  size,
}: {
  channelId: string | null;
  icon: string | null | undefined;
  size: number;
}) {
  const orgId = useOrgId();
  const dir = useDirectory();
  return <ChannelFaceCore orgId={orgId} dir={dir} channelId={channelId} icon={icon} size={size} />;
}

const ChannelFaceCore = memo(function ChannelFaceCore({
  orgId,
  dir,
  channelId,
  icon,
  size,
}: {
  orgId: string;
  dir: Directory;
  channelId: string | null;
  icon: string | null | undefined;
  size: number;
}) {
  const roster = useRoster(orgId, channelId ?? "", Boolean(channelId) && !icon);
  // Two of its agents, else the "#": never one face alone nor a person's (`groupFaces`).
  const faces = useMemo(
    () =>
      groupFaces(roster.data ?? [], {
        photo: Boolean(icon),
        isDoug: (m) => isRightHand(dir.agentById.get(m.id)),
      }),
    [roster.data, icon, dir.agentById],
  );
  return <GroupPhoto icon={icon} size={size} faces={faces} />;
});
