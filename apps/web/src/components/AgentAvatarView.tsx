import { type AgentAppearance, type AgentState, Avatar, type AvatarProps } from "@dougbot/ui";
import { lookOf } from "@/lib/look";

export type AgentAvatarViewProps = Omit<AvatarProps, "kind" | "running" | "state" | "appearance" | "presence"> & {
  /** A static agent preview (onboarding, invite, public marketplace): no live workspace directory or stream hooks. */
  agent?: {
    appearance?: unknown;
    name?: string;
    handle?: string;
    role?: string;
    builtin?: string | null;
    photo?: string | null;
  } | null;
  appearance?: AgentAppearance;
  state?: AgentState;
  running?: boolean;
};

/**
 * Pure static twin of `AgentAvatar` for public, auth, and invite routes that render an agent's face without pulling
 * the live workspace directory, presence, or realtime stream bundle.
 */
export function AgentAvatarView({ agent, appearance, state, running, ...rest }: AgentAvatarViewProps) {
  return (
    <Avatar
      kind="agent"
      who={{ name: agent?.name ?? rest.name, handle: agent?.handle, role: agent?.role, builtin: agent?.builtin }}
      imageUrl={agent?.photo ?? undefined}
      appearance={appearance ?? lookOf(agent)}
      state={state ?? (running ? "thinking" : undefined)}
      {...rest}
    />
  );
}
