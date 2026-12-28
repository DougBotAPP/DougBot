import type { PeerUser } from "@dougbot/live/awareness";
import { cx } from "@dougbot/ui";
import { type CSSProperties, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar, PersonAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";

/** Resolves a peer's display name from the workspace directory without pulling Yjs or live document helpers. */
export function usePeerName(): (user: PeerUser) => string {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  return useCallback(
    (user: PeerUser): string =>
      user.kind === "agent"
        ? (dir.anyAgent(user.id)?.name ?? t("channel.unknownAgent"))
        : (dir.memberById.get(user.id)?.name ?? t("channel.unknownPerson")),
    [dir, t],
  );
}

/**
 * A peer's face: a person's photo or initials in a circle, an agent's living symbol (writing while it works in the
 * file). `ring` draws the 2 px ring in their color around the surface's own (the header's stack).
 */
export function PeerFace({
  user,
  name,
  color,
  size = "sm",
  working = false,
  ring = false,
  labelled = false,
  className,
}: {
  user: PeerUser;
  name: string;
  color?: string;
  size?: "xs" | "sm";
  working?: boolean;
  ring?: boolean;
  /** No name beside it: screen readers read the face's. */
  labelled?: boolean;
  className?: string;
}) {
  const style = color ? ({ "--peer": color } as CSSProperties) : undefined;
  const cls = cx("lf-face", ring && "lf-face--ring", className);
  if (user.kind === "agent") {
    return (
      <AgentAvatar
        agentId={user.id}
        name={name}
        size={size}
        state={working ? "writing" : "idle"}
        running={working}
        labelled={labelled}
        className={cls}
        style={style}
      />
    );
  }
  return <PersonAvatar id={user.id} name={name} size={size} labelled={labelled} className={cls} style={style} />;
}
