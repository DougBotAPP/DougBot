import { opensDetails } from "@dougbot/client/lib/audience";
import { type BotKitState, resolveBotState } from "@dougbot/client/lib/bot-state";
import { isOutOfOffice } from "@dougbot/client/lib/presence";
import { splitAtNames } from "@dougbot/client/lib/text";
import type { Expression } from "@dougbot/ui/agent/engine";
import { createContext, Fragment, memo, type ReactNode, useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { type Gaze, wearsDougLogo } from "@/agent/AgentAvatar";
import { useAgentLiveBotState } from "@/agent/bot-live-state";
import type { AgentLookInput } from "@/agent/looks";
import { type AgentMode, agentLayout, framedByDefault } from "@/agent/poses";
import { AgentAvatar, PersonAvatar, WithPresence } from "@/ui";
import { router } from "@/ui/navigation";
import { useChatsRowEnv } from "../chats/row-env";
import { type PresenceOf, usePresenceOf } from "../status/hooks";
import { type Directory, useDirectory } from "./hooks";
import { agentLook } from "./logic";
import { usePersonPhoto } from "./photo";
import { useSheetIfAny } from "./SheetHost";

interface FaceProps {
  who: { type: string; id: string | null } | null | undefined;
  size: number;
  mode?: AgentMode;
  estado?: BotKitState | undefined;
  channelId?: string | undefined;
  live?: boolean;
  /** Agents only: the sky tile (default by size, see AgentAvatar). */
  framed?: boolean;
  presence?: boolean;
  /** With `presence`: false omits the corner dot (e.g. a header whose subtitle already states the presence). */
  dot?: boolean;
  ring?: string;
  /** The tile's corner (default 30% of the side, see AgentAvatar). */
  radius?: number | undefined;
}

/**
 * Hoisted `Directory` for lists outside `ChatsScreen` (search results, issue activity) so every row's `<Face>` /
 * `<AgentFace>` reads one shared lookup instead of mounting three TanStack Query observers per row.
 */
const FaceDirectoryContext = createContext<Directory | null>(null);

export function FaceDirectoryProvider({ dir, children }: { dir: Directory; children: ReactNode }) {
  return <FaceDirectoryContext.Provider value={dir}>{children}</FaceDirectoryContext.Provider>;
}

/** Provides a hoisted `Directory` if no ancestor already provides one (either `ChatsRowEnv` or `FaceDirectory`). */
export function WithFaceDirectory({ children }: { children: ReactNode }) {
  const rowEnv = useChatsRowEnv();
  const existing = useContext(FaceDirectoryContext);
  if (rowEnv || existing) return <>{children}</>;
  return <OwnFaceDirectory>{children}</OwnFaceDirectory>;
}

function OwnFaceDirectory({ children }: { children: ReactNode }) {
  const dir = useDirectory();
  return <FaceDirectoryContext.Provider value={dir}>{children}</FaceDirectoryContext.Provider>;
}

/**
 * A person's or an agent's face. Agents are living bodies; long lists pass
 * `live={false}` (a still frame). `presence`: its badge on the corner (ADR 0084), ringed in `ring` (the surface
 * behind; default the page's color).
 */
export const Face = memo(function Face(props: FaceProps) {
  const rowEnv = useChatsRowEnv();
  const hoistedDir = useContext(FaceDirectoryContext);
  const { radius } = props;
  if (props.who?.type === "agent")
    return (
      <AgentFace
        agentId={props.who.id}
        size={props.size}
        mode={props.mode}
        estado={props.estado}
        channelId={props.channelId}
        live={props.live}
        framed={props.framed}
        presence={props.presence}
        dot={props.dot}
        ring={props.ring}
        radius={radius}
      />
    );
  if (rowEnv) return <FaceCore {...props} dir={rowEnv.dir} presenceOf={rowEnv.presenceOf} />;
  if (hoistedDir) return <FaceCore {...props} dir={hoistedDir} />;
  return <FaceStandalone {...props} />;
});

function FaceStandalone(props: FaceProps) {
  const dir = useDirectory();
  return <FaceCore {...props} dir={dir} />;
}

function FaceCore({
  who,
  size,
  presence = false,
  dot = true,
  ring,
  radius,
  dir,
  presenceOf: givenPresence,
}: FaceProps & { dir: Directory; presenceOf?: PresenceOf }) {
  const member = who?.type !== "agent" && who?.id ? dir.memberById.get(who.id) : undefined;
  const photo = usePersonPhoto(member ? (member.avatarUrl ?? member.image) : null);
  const face = <PersonAvatar name={dir.nameOf(who) || "?"} size={size} photo={photo} radius={radius} />;
  if (!presence || !who?.id || !dot) return face;
  return (
    <Badged who={{ type: who.type, id: who.id }} size={size} ring={ring} inset={0} presenceOf={givenPresence}>
      {face}
    </Badged>
  );
}

/**
 * An agent's picture on a surface about it: a tap opens its profile and the sheet it sits on gives way. Plain for who
 * has no details to reach (`opensDetails`).
 */
export function OpensAgent({ agentId, children }: { agentId: string; children: ReactNode }) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const sheet = useSheetIfAny();
  const agent = dir.anyAgent(agentId);
  if (!agent || !opensDetails(agent)) return <>{children}</>;
  return (
    <Pressable
      onPress={() => {
        sheet?.close();
        router.push(`/agent/${agentId}`);
      }}
      accessibilityRole="button"
      accessibilityLabel={t("profile.of", { name: agent.name })}
      hitSlop={8}
      style={({ pressed }) => pressed && whoStyles.pressed}
    >
      {children}
    </Pressable>
  );
}

interface AgentFaceProps {
  agentId: string | null | undefined;
  size: number;
  mode?: AgentMode;
  estado?: BotKitState | undefined;
  channelId?: string | undefined;
  live?: boolean;
  /** The sky tile (default by size, see AgentAvatar). */
  framed?: boolean;
  /** Its presence badge outside the corner (ADR 0084). */
  presence?: boolean;
  /** With `presence`: false omits the corner dot (e.g. a header whose subtitle already states the presence). */
  dot?: boolean;
  /** The surface behind the badge (default the page's color). */
  ring?: string;
  /** Where it looks for a moment (see `AgentAvatar`). */
  gaze?: Gaze | undefined;
  /** A face it holds for a moment (a hello, a cheer). */
  expression?: Expression | undefined;
  /** Only its sky in the frame: away on a routine. */
  bodyless?: boolean | undefined;
  /** The tile's corner (default 30% of the side, see AgentAvatar). */
  radius?: number | undefined;
}

const EMPTY_MOMENT: PresentAgentFaceProps["moment"] = {};

/** An agent by id (its look from the directory); reads live run state (`botStateIn`) and celebration (`terminou`). */
export const AgentFace = memo(function AgentFace(props: AgentFaceProps) {
  const rowEnv = useChatsRowEnv();
  const hoistedDir = useContext(FaceDirectoryContext);
  if (rowEnv) return <AgentFaceCore {...props} dir={rowEnv.dir} presenceOf={rowEnv.presenceOf} />;
  if (hoistedDir) return <AgentFaceCore {...props} dir={hoistedDir} />;
  return <AgentFaceStandalone {...props} />;
});

function AgentFaceStandalone(props: AgentFaceProps) {
  const dir = useDirectory();
  return <AgentFaceCore {...props} dir={dir} />;
}

function AgentFaceCore(props: AgentFaceProps & { dir: Directory; presenceOf?: PresenceOf }) {
  // Explicit `estado` or `bodyless` overrides run/finish state in `resolveBotState`, so skip the live store listener.
  const liveAgentId = props.bodyless || props.estado ? null : props.agentId;
  if (liveAgentId) return <AgentFaceLive {...props} liveAgentId={liveAgentId} />;
  return <AgentFaceView {...props} liveState={null} />;
}

function AgentFaceLive({
  liveAgentId,
  ...props
}: AgentFaceProps & { dir: Directory; presenceOf?: PresenceOf; liveAgentId: string }) {
  const liveState = useAgentLiveBotState(liveAgentId, props.channelId);
  return <AgentFaceView {...props} liveState={liveState} />;
}

function AgentFaceView({
  agentId,
  size,
  mode = "idle",
  estado,
  live = true,
  framed,
  presence = false,
  dot = true,
  ring,
  gaze,
  expression,
  bodyless,
  radius,
  dir,
  presenceOf: givenPresence,
  liveState,
}: AgentFaceProps & { dir: Directory; presenceOf?: PresenceOf; liveState: BotKitState | null }) {
  const look = agentLook(agentId ? dir.anyAgent(agentId) : undefined);
  const runState =
    liveState === "pensando" || liveState === "trabalhando" || liveState === "pedindo" ? liveState : null;
  const finished = liveState === "terminou";
  const moment = useMemo(
    () =>
      gaze === undefined && expression === undefined && bodyless === undefined && radius === undefined
        ? EMPTY_MOMENT
        : { gaze, expression, bodyless, radius },
    [gaze, expression, bodyless, radius],
  );
  if (presence && agentId)
    return givenPresence ? (
      <PresentAgentFaceCore
        agentId={agentId}
        look={look}
        size={size}
        mode={mode}
        estado={estado}
        runState={runState}
        finished={finished}
        live={live}
        framed={framed}
        dot={dot}
        ring={ring}
        moment={moment}
        presenceOf={givenPresence}
      />
    ) : (
      <PresentAgentFace
        agentId={agentId}
        look={look}
        size={size}
        mode={mode}
        estado={estado}
        runState={runState}
        finished={finished}
        live={live}
        framed={framed}
        dot={dot}
        ring={ring}
        moment={moment}
      />
    );
  const resolved = resolveBotState({ estado, bodyless, expression, runState, finished, mode });
  return (
    <AgentAvatar
      agent={look}
      size={size}
      mode={mode}
      estado={resolved}
      live={live}
      framed={framed}
      {...(gaze ? { gaze } : {})}
      {...(expression ? { expression } : {})}
      {...(bodyless ? { bodyless } : {})}
      radius={radius}
    />
  );
}

interface PresentAgentFaceProps {
  agentId: string;
  look: AgentLookInput;
  size: number;
  mode: AgentMode;
  estado: BotKitState | undefined;
  runState: "pensando" | "trabalhando" | "pedindo" | null;
  finished: boolean;
  live: boolean;
  framed: boolean | undefined;
  dot: boolean;
  ring: string | undefined;
  moment: {
    gaze?: Gaze | undefined;
    expression?: Expression | undefined;
    bodyless?: boolean | undefined;
    radius?: number | undefined;
  };
}

function PresentAgentFace(props: PresentAgentFaceProps) {
  const of = usePresenceOf();
  return <PresentAgentFaceCore {...props} presenceOf={of} />;
}

const PresentAgentFaceCore = memo(function PresentAgentFaceCore({
  agentId,
  look,
  size,
  mode,
  estado,
  runState,
  finished,
  live,
  framed,
  dot,
  ring,
  moment,
  presenceOf: of,
}: PresentAgentFaceProps & { presenceOf: PresenceOf }) {
  const shown = of.agent(agentId);
  const status = shown?.status?.status;
  const asleep = mode === "idle" && isOutOfOffice(status);
  const resolved = resolveBotState({
    estado,
    bodyless: moment.bodyless,
    expression: moment.expression,
    runState,
    finished,
    mode,
    presence: shown?.presence,
    asleep,
  });
  return (
    <WithPresence
      size={size}
      presence={shown?.presence}
      inset={agentBadgeInset(look, size, framed)}
      corner={wearsDougLogo(look) ? "top" : "bottom"}
      dot={dot}
      {...(ring !== undefined ? { ring } : {})}
    >
      <AgentAvatar
        agent={look}
        size={size}
        mode={asleep ? "sleep" : mode}
        estado={resolved}
        live={live}
        framed={framed}
        {...(moment.gaze ? { gaze: moment.gaze } : {})}
        {...(moment.expression ? { expression: moment.expression } : {})}
        {...(moment.bodyless ? { bodyless: true } : {})}
        radius={moment.radius}
      />
    </WithPresence>
  );
});

/**
 * Where an agent's badge sits in from its box's right and bottom edges: in a tile, at the tile's corner; standing on its own
 * (the tiny faces, the big hero), at its body's (`agentLayout`), narrower than the box.
 */
export function agentBadgeInset(look: AgentLookInput, size: number, framed?: boolean): number {
  if (framed ?? framedByDefault(size)) return 0;
  const accessory = Boolean(look.accessory && look.accessory !== "none");
  // A body has round corners of its own: a sixteenth further in, or the dot floats apart from it.
  return Math.round((size - agentLayout(size, accessory).inner) / 2 + size / 16);
}

/** A face with its presence (people's from the people, agents' from their work); none while it loads. */
function Badged({
  who,
  size,
  ring,
  inset,
  corner = "bottom",
  dot = true,
  presenceOf: givenPresence,
  children,
}: {
  who: { type: string; id: string };
  size: number;
  ring: string | undefined;
  inset: number;
  corner?: "bottom" | "top";
  dot?: boolean;
  presenceOf?: PresenceOf;
  children: ReactNode;
}) {
  if (givenPresence) {
    const presence =
      who.type === "agent" ? givenPresence.agent(who.id)?.presence : givenPresence.person(who.id)?.presence;
    return (
      <WithPresence
        size={size}
        presence={presence}
        inset={inset}
        corner={corner}
        dot={dot}
        {...(ring !== undefined ? { ring } : {})}
      >
        {children}
      </WithPresence>
    );
  }
  return (
    <BadgedWithHook who={who} size={size} ring={ring} inset={inset} corner={corner} dot={dot}>
      {children}
    </BadgedWithHook>
  );
}

function BadgedWithHook({
  who,
  size,
  ring,
  inset,
  corner = "bottom",
  dot = true,
  children,
}: {
  who: { type: string; id: string };
  size: number;
  ring: string | undefined;
  inset: number;
  corner?: "bottom" | "top";
  dot?: boolean;
  children: ReactNode;
}) {
  const of = usePresenceOf();
  // An agent's face says free, at work, waiting on you, out or offline (ADR 0084 addendum); a person's, theirs.
  const presence = who.type === "agent" ? of.agent(who.id)?.presence : of.person(who.id)?.presence;
  return (
    <WithPresence
      size={size}
      presence={presence}
      inset={inset}
      corner={corner}
      dot={dot}
      {...(ring !== undefined ? { ring } : {})}
    >
      {children}
    </WithPresence>
  );
}

/**
 * An agent named in a line of text: its still face, the text's size, then its name (the web's `.ac-who`). A child of a
 * `<Text>`; the face is an inline view lifted onto the capitals. A space plus 0.2 of the size before it, 0.4 after, as
 * on the web; `lead` (it opens the text) drops the one before.
 */
export function AgentWho({
  agentId,
  name,
  size = 14,
  lead = false,
}: {
  agentId: string | null | undefined;
  name: string;
  size?: number;
  lead?: boolean;
}) {
  // A view inside a line of text sits on the baseline and iOS drops its margins, so the face touched the name: the
  // room around it is text (a narrow space before, unless it opens the line, and after), and it is lowered to sit on
  // the words' middle (its bottom on the baseline put it a little high next to lowercase text).
  return (
    <RNText style={whoStyles.who}>
      {lead ? "" : NARROW}
      <View style={{ width: size, height: size, transform: [{ translateY: Math.round(size * 0.2) }] }}>
        <AgentFace agentId={agentId} size={size} live={false} />
      </View>
      {NARROW}
      {name}
    </RNText>
  );
}

/** `text` with each agent's name, where it first stands as a word, drawn as `AgentWho`: children for a `<Text>`. */
export function withAgentFaces(
  text: string,
  who: { name: string; agentId: string | null | undefined }[],
  size?: number,
) {
  const parts = splitAtNames(
    text,
    who.map((w) => w.name),
  );
  if (parts.every((p) => typeof p === "string")) return text;
  return parts.map((p, i) =>
    typeof p === "string" ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in order
      <Fragment key={i}>{p}</Fragment>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: same
      <AgentWho key={i} agentId={who[p]?.agentId} name={who[p]?.name ?? ""} size={size} lead={i === 0} />
    ),
  );
}

/** A narrow no-break space: the gap between an inline face and its name, as text. */
const NARROW = "\u202F";

const whoStyles = StyleSheet.create({
  who: { fontWeight: "600" },
  pressed: { opacity: 0.6 },
});
