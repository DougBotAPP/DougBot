import type { Actor, RunBotState } from "@dougbot/client";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { type AgentFace, agentFaceWord, isOutOfOffice } from "@dougbot/client/lib/presence";
import { splitAtNames } from "@dougbot/client/lib/text";
import { agentStateIn, agentWorkingIn, botStateIn } from "@dougbot/client/realtime/streams";
import {
  type AgentAppearance,
  type AgentState,
  Avatar,
  type AvatarProps,
  type PhotoMood,
  PixelSpinner,
  type PixelSpinnerSize,
} from "@dougbot/ui";
import { memo, type ReactNode, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { colorOf } from "@/components/Sky";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresenceIn, usePersonPresence } from "@/hooks/usePresence";
import { opensItsBlock } from "@/lib/inline";
import { lookOf } from "@/lib/look";
import { useStreamsStructural } from "@/realtime/context";

type AgentAvatarProps = Omit<AvatarProps, "kind" | "running" | "state" | "appearance" | "presence"> & {
  /** A real agent: its look from the directory, its live state from the run store. */
  agentId?: string;
  /** An agent object at hand (an onboarding preset, the customizer's draft: its name, trade and a photo picked). */
  agent?: {
    id?: string;
    appearance?: unknown;
    name?: string;
    handle?: string;
    role?: string;
    photo?: string | null;
    photoMoods?: Partial<Record<PhotoMood, string>> | null;
  } | null;
  /** Overrides the look (the customizer's preview and choices). */
  appearance?: AgentAppearance;
  channelId?: string;
  state?: AgentState;
  /** Shows the "running" halo (a preview without a live run). */
  running?: boolean;
  /** Out of office (its plan or budget is spent): asleep while none of its runs works. */
  asleep?: boolean;
  /**
   * Its presence badge (ADR 0084): `true` reads it live (from its work, offline with no AI), a value draws that one.
   * Only where presence matters (the sidebar, member lists, profile cards, messages), never on the tiny receipts.
   */
  presence?: boolean | AgentFace | null;
};

/**
 * The only way `apps/web` draws an agent: the living symbol with the agent's
 * appearance (color, eyes, accessory) and, for a real agent, the live run
 * state (looks around while it thinks, dash eyes while words arrive).
 * `channelId` limits the state to one conversation; `state` overrides it.
 */
export const AgentAvatar = memo(function AgentAvatar(props: AgentAvatarProps) {
  const id = props.agentId ?? props.agent?.id;
  if (id) {
    if (props.state !== undefined && props.presence !== true) {
      return <StaticAgentAvatar {...props} agentId={id} />;
    }
    return <SubscribedAgentAvatar {...props} agentId={id} />;
  }
  const { agent, appearance, state, running, asleep: _s, channelId: _c, agentId: _a, presence: _p, ...rest } = props;
  const given = typeof props.presence === "string" ? props.presence : null;
  const draft = agent as
    | {
        name?: string;
        handle?: string;
        role?: string;
        builtin?: string | null;
        photo?: string | null;
        photoMoods?: Partial<Record<PhotoMood, string>> | null;
      }
    | null
    | undefined;
  return (
    <Avatar
      kind="agent"
      who={{ name: draft?.name ?? props.name, handle: draft?.handle, role: draft?.role, builtin: draft?.builtin }}
      imageUrl={draft?.photo ?? undefined}
      imageMoods={draft?.photoMoods ?? null}
      appearance={appearance ?? lookOf(agent)}
      state={state ?? (running ? "thinking" : undefined)}
      presence={given}
      {...rest}
    />
  );
});

/** An agent named in a line of text: its face at the text's size, then its name (`.ac-who`). */
export function AgentWho({
  agentId,
  name,
  appearance,
}: {
  agentId?: string;
  name: string;
  appearance?: AgentAppearance;
}) {
  return (
    <span className="ac-who" ref={(el) => markLead(el)}>
      <AgentAvatar agentId={agentId} size="xs" name={name} appearance={appearance} />
      <b>{name}</b>
    </span>
  );
}

/**
 * Anyone named in a line of text: an agent's face or a person's, at the text's size, then their name (`.ac-who`).
 * `faceOnly` where the words after it say who, or say what it is (a calendar item's title after its owner's face).
 * `size` draws a face larger than the text (`--who-face` sets its box); an agent at `work` moves, or rests stopped.
 */
export function ActorWho({
  actor,
  name,
  faceOnly,
  size = "xs",
  work,
}: {
  actor: Actor;
  name: string;
  faceOnly?: boolean;
  size?: "xs" | "sm";
  work?: "running" | "stalled";
}) {
  return (
    <span className="ac-who" ref={(el) => markLead(el)}>
      {actor.type === "agent" && work ? (
        <AgentAvatar
          agentId={actor.id}
          size={size}
          name={name}
          running={work === "running"}
          state={work === "running" ? "writing" : undefined}
          expression={work === "stalled" ? "closed" : undefined}
        />
      ) : (
        <ActorAvatar actor={actor} size={size} name={name} />
      )}
      {!faceOnly && <b>{name}</b>}
    </span>
  );
}

const markLead = (el: HTMLElement | null) => {
  el?.toggleAttribute("data-lead", opensItsBlock(el));
};

/** `text` with the agent's name, where it first stands as a word, drawn as `AgentWho`. */
export function withAgentFace(text: string, name: string, agentId?: string): ReactNode {
  return withAgentFaces(text, [{ name, agentId }]);
}

/** `text` with each agent's name, where it first stands as a word, drawn as `AgentWho` ("Atlas respondeu à Ada"). */
export function withAgentFaces(text: string, who: { name: string; agentId?: string }[]): ReactNode {
  const parts = splitAtNames(
    text,
    who.map((w) => w.name),
  );
  if (parts.every((p) => typeof p === "string")) return text;
  return (
    <>
      {parts.map((p, i) => {
        if (typeof p === "string") return p;
        const w = who[p];
        // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in order
        return <AgentWho key={i} agentId={w?.agentId} name={w?.name ?? ""} />;
      })}
    </>
  );
}

type KnownAvatar = AgentAvatarProps & { agentId: string };

function useAvatarProps(
  {
    agentId,
    agent,
    channelId: _channel,
    state,
    running: _running,
    asleep: _asleep,
    presence,
    presenceLabel,
    appearance,
    ...rest
  }: KnownAvatar,
  live?: Pick<AvatarProps, "state" | "estado" | "presence" | "presenceLabel">,
): AvatarProps {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const known = dir.anyAgent(agentId);
  const simple = simpleModeOf(org.chatPrefs);
  return {
    kind: "agent",
    state,
    appearance: appearance ?? lookOf(known ?? agent),
    who: known
      ? { name: known.name, handle: known.handle, role: known.role, builtin: known.builtin }
      : { name: rest.name },
    imageUrl: known?.photo ?? undefined,
    imageMoods: live ? (known?.photoMoods ?? agent?.photoMoods ?? null) : undefined,
    initials: dir.agentInitials(agentId),
    presence: typeof presence === "string" ? presence : null,
    presenceLabel,
    ...live,
    ...rest,
    staticSvg: rest.staticSvg || simple,
    parado: simple || rest.parado,
  };
}

function StaticAgentAvatar(props: KnownAvatar) {
  const avatar = useAvatarProps(props);
  return <Avatar {...avatar} />;
}

function SubscribedAgentAvatar(props: KnownAvatar) {
  const { agentId, channelId, state, running, asleep, presence, presenceLabel } = props;
  const { t } = useTranslation();
  // The animation may follow just one conversation, but the badge reflects work anywhere.
  const { live, doing, workingIn } = useStreamsStructural((s) => ({
    live: agentStateIn(s, agentId, channelId),
    doing: botStateIn(s, agentId, channelId),
    workingIn: agentWorkingIn(s, agentId),
  }));
  const shown = useAgentPresenceIn(agentId, workingIn);
  const asks = shown?.waiting === true;
  const effectiveAsleep = asleep ?? isOutOfOffice(shown?.line);
  const idle = running ? "thinking" : asks ? "waiting" : effectiveAsleep ? "sleeping" : "idle";
  const finished = useJustFinished(agentId, channelId, doing);
  const avatar = useAvatarProps(props, {
    state: state ?? (live === "idle" ? idle : live),
    estado: state ? undefined : (doing ?? (finished && !asks ? "terminou" : undefined)),
    ...(presence === true
      ? {
          presence: shown?.presence ?? null,
          presenceLabel: presenceLabel ?? (shown ? agentFaceWord(t, shown.presence) : undefined),
        }
      : {}),
  });
  return <Avatar {...avatar} />;
}

/**
 * A reply that just ended: the bot shows "terminou" (IDENTIDADE.md §7), then rests. Uses the shared finish tracker
 * (`packages/client/src/lib/bot-state.ts`, 4000 ms for the kit's 3.87 s celebration turn) so every face of the agent
 * celebrates together.
 */
function useJustFinished(agentId: string, channelId: string | undefined, live: RunBotState | null): boolean {
  const {
    presence: { finishes: finishTracker },
  } = useOrg();
  const was = useRef({ agentId, channelId, live, finishTracker });
  useEffect(() => {
    const previous = was.current;
    if (previous.finishTracker === finishTracker && previous.agentId === agentId && previous.channelId === channelId)
      finishTracker.onTransition(agentId, previous.live, live);
    was.current = { agentId, channelId, live, finishTracker };
  }, [agentId, channelId, live, finishTracker]);
  return useSyncExternalStore(
    useCallback((read: () => void) => finishTracker.subscribe(read, agentId), [agentId, finishTracker]),
    () => finishTracker.isFinished(agentId),
    () => false,
  );
}

/**
 * The working indicator for an agent's work (the pixel orbit in its own
 * tones); the neutral one is `Icon name="spinner"` / `PixelSpinner` alone.
 */
export function AgentSpinner({
  agentId,
  size = 14,
  label,
}: {
  agentId: string | null | undefined;
  size?: PixelSpinnerSize;
  label?: string;
}) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const agent = agentId ? dir.agentById.get(agentId) : undefined;
  return <PixelSpinner size={size} color={agent ? colorOf(agent) : undefined} label={label} />;
}

/**
 * Anyone's avatar by actor: agents get the living symbol with their look,
 * people their photo or initials.
 */
export function ActorAvatar({
  actor,
  name,
  ...rest
}: Omit<AvatarProps, "kind" | "running" | "state" | "imageUrl" | "appearance" | "presence"> & {
  actor: { type: "agent" | "person"; id: string };
  /** The live presence badge (ADR 0084). */
  presence?: boolean;
}) {
  if (actor.type === "agent") return <AgentAvatar agentId={actor.id} name={name} {...rest} />;
  return <PersonAvatar id={actor.id} name={name} {...rest} />;
}

type PersonAvatarProps = Omit<AvatarProps, "kind" | "imageUrl" | "presence"> & {
  id: string;
  /** The live presence badge (ADR 0084): as others see them (a hidden person reads offline), yours as you chose. */
  presence?: boolean;
};

/** A workspace member's face: the uploaded photo (or the sign-in one) or initials. */
export function PersonAvatar({ id, presence, ...rest }: PersonAvatarProps) {
  if (presence) return <PresentPersonAvatar id={id} {...rest} />;
  return <MemberAvatar id={id} presence={null} {...rest} />;
}

function PresentPersonAvatar({ id, ...rest }: Omit<PersonAvatarProps, "presence">) {
  const { t } = useTranslation();
  const shown = usePersonPresence(id);
  return (
    <MemberAvatar
      id={id}
      presence={shown?.presence ?? null}
      presenceLabel={shown ? t(`presence.${shown.presence}`) : undefined}
      {...rest}
    />
  );
}

function MemberAvatar({ id, name, ...rest }: Omit<AvatarProps, "kind" | "imageUrl"> & { id: string }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  return <Avatar kind="person" name={name} imageUrl={dir.memberById.get(id)?.image} {...rest} />;
}
