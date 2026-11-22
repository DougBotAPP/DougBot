import { bodyTones, drawAccessory, drawAgent, drawSleep, type Expression, EYE_COLOR } from "@dougbot/ui/agent/engine";
import type { DougFaceName } from "@dougbot/ui/motion/doug-face";
import { avatarSkyCell, avatarSkyCells, avatarSkyTones } from "@dougbot/ui/sky/avatar";
import { memo, useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image, StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { botDoAgente, corDoBot, estadoDoModo, type IconColor, iconColorOf } from "@/brand/bots";
import { iconSvg } from "@/brand/doug-icons.js";
import { appHeaders, lastCookie } from "@/lib/auth";
import { photoSource } from "@/lib/photo";
import { serverUrl } from "@/lib/server";
import { DougLogo, scopeSvgIds } from "@/ui/DougLogo";
import { DougFace } from "@/ui/motion/DougFace";
import type { AgentLookInput } from "./looks";
import { type AgentMode, agentLayout, framedLayout, poseFor, STILL_T } from "./poses";
import { asCtx, compile, RecordingContext } from "./recorder";

const GAZE: Record<Gaze, { look: [number, number]; turn: [number, number] }> = {
  up: { look: [0, -0.14], turn: [0, -0.35] },
  down: { look: [0, 0.14], turn: [0, 0.35] },
};

export interface AgentAvatarProps {
  agent: AgentLookInput;
  /** Box size in points. */
  size: number;
  mode?: AgentMode;
  /** Kept for callers: DougBot's bots are still drawings (their eyes say the state by their shape). */
  live?: boolean;
  /** The agent's name, for screen readers. */
  name?: string;
  /** Kept for callers: the bots are glass pieces of their own, never in a tile. */
  framed?: boolean;
  /** A face held for a moment (the sign-in screens, a hello): the identity's state that matches it. */
  expression?: Expression;
  /** Kept for callers (the old bodies looked up or down): DougBot's bots look up only to ask. */
  gaze?: Gaze;
  /** Away on a routine: the piece dims until it comes back. */
  bodyless?: boolean;
  /** The tile's corner (framed only). Default 30% of the side; `size / 2` inside a fully round pill. */
  radius?: number;
}

/** Up or down the screen. */
export type Gaze = "up" | "down";

/**
 * The real photo sits where the Doug's glass frame is (`QUADRO`: 10…110 of 120, corner 28), so a photo and a drawn bot
 * line up in a list and the presence badge keeps its corner.
 */
export const PHOTO_INSET = 10 / 120;
export const PHOTO_RADIUS = 28 / 120;

/** One frame of an agent as drawing commands (the engine draws, the recorder keeps the commands). */
export function agentFrame(
  agent: AgentLookInput,
  size: number,
  mode: AgentMode,
  t: number,
  seed: number,
  reduced: boolean,
  frame?: { dark: boolean },
  expression?: Expression,
  dark = frame?.dark ?? false,
  extra?: { gaze?: Gaze | undefined; bodyless?: boolean | undefined },
) {
  const accessory = agent.accessory && agent.accessory !== "none" ? agent.accessory : undefined;
  const box = frame ? framedLayout(size, Boolean(accessory)) : agentLayout(size, Boolean(accessory));
  const rec = new RecordingContext();
  if (frame) {
    // The tile's sky (`@dougbot/ui/sky/avatar`): a Bayer dither from the top tone to the bottom one.
    const [top, bottom] = avatarSkyTones(agent.color, frame.dark);
    const n = avatarSkyCells(size * 2);
    const cell = size / n;
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        rec.fillStyle = avatarSkyCell(x, y, n) ? bottom : top;
        rec.fillRect(x * cell, y * cell, cell, cell);
      }
  }
  // Away on a routine: the frame keeps its sky and waits for it.
  if (frame && extra?.bodyless) return compile(rec.commands);
  const base = poseFor(mode, t, seed, reduced);
  const looked = extra?.gaze ? { ...base, ...GAZE[extra.gaze] } : base;
  drawAgent(asCtx(rec), box.x, box.y, box.inner, {
    color: agent.color,
    eyes: agent.eyes,
    cells: box.cells,
    pose: expression ? { ...looked, expression, blink: false } : looked,
    after: (ctx, side, body) => {
      if (box.withAccessory && accessory) drawAccessory(ctx, side, accessory, body, t, mode === "run");
      // A sleeping agent's zz: the body's darkest tone on a light page, white on a dark one.
      if (mode === "sleep")
        drawSleep(
          ctx,
          side,
          body,
          dark ? EYE_COLOR : (bodyTones(agent.color)[0] ?? EYE_COLOR),
          // A still frame shows both z's.
          reduced || t === STILL_T ? undefined : t,
        );
    },
  });
  return compile(rec.commands);
}

/** Each color's face drawn once (the icon family's code is long): by color and whether it sleeps. */
const FACE_XML = new Map<string, string>();
function faceIconXml(color: IconColor, asleep: boolean): string {
  const key = `${color}:${asleep}`;
  let xml = FACE_XML.get(key);
  if (!xml) {
    xml = iconSvg({ ground: "night", color, face: asleep ? "asleep" : "normal", pose: "front" }, "favicon");
    FACE_XML.set(key, xml);
  }
  return xml;
}

/**
 * Whether this agent's face is the Doug's official logo (no photo of its own): its head peeks into the tile's bottom
 * right, so a corner mark (presence) goes to the corner above instead of onto its eyes.
 */
export function wearsDougLogo(agent: AgentLookInput): boolean {
  if (agent.photo) return false;
  const bot = botDoAgente({
    name: agent.name,
    handle: agent.handle,
    role: agent.role,
    id: agent.id ?? agent.color,
    look: agent.shape ? { shape: agent.shape, color: agent.color, eyes: agent.eyes, accessory: agent.accessory } : null,
  });
  return "bot" in bot && bot.bot === "doug";
}

/**
 * An agent: its real photo when the person gave it one (`agent.photo`, ADR-less fork feature: the same contract as the
 * web), else its DougBot drawn by code (`dougbot-avatar.js`, IDENTIDADE.md §8) as SVG, never an image file. The form
 * says the trade, the Doug is a bot's head in a piece of green glass, and the mode/presence picks one of the five
 * states (ok, trabalhando, pedindo, terminou, dormindo). Below 60 the Doug's head fills his piece; from 44 up, and
 * only on the dark stage, the bot lights the floor under it (§7 "Tamanhos"). A photo that fails falls back to the
 * drawing.
 */
function AgentAvatarView({ agent, size, mode = "idle", name, expression, bodyless = false, radius }: AgentAvatarProps) {
  const { t: tr } = useTranslation();
  // Ids inside the SVG are per drawing: two bots on a web page never share a gradient (native scopes them anyway).
  const id = `b${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const bot = useMemo(
    () =>
      botDoAgente({
        name: agent.name ?? name,
        handle: agent.handle,
        role: agent.role,
        id: agent.id ?? agent.color,
        look: agent.shape
          ? { shape: agent.shape, color: agent.color, eyes: agent.eyes, accessory: agent.accessory }
          : null,
      }),
    [agent.name, name, agent.handle, agent.role, agent.id, agent.color, agent.shape, agent.eyes, agent.accessory],
  );
  const estado = bodyless ? "dormindo" : estadoDoModo(mode, expression);
  // The redesign's face (docs/adr/doug-0057-redesign-vidro-celular.md, rule 6): the brand's head in the agent's color on
  // the night's glass, the mockups' own drawing (`iconSvg`, its favicon crop); asleep when the agent rests.
  const xml = useMemo(
    () => scopeSvgIds(faceIconXml(iconColorOf(corDoBot(bot)), estado === "dormindo"), id),
    [bot, estado, id],
  );
  const photo = useMemo(() => photoSource(agent.photo ?? null, serverUrl(), appHeaders(lastCookie())), [agent.photo]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (photo?.uri) setFailed(false);
  }, [photo?.uri]);
  const label = name
    ? tr(estado === "trabalhando" ? "mobile.a11y.agentWorking" : "mobile.a11y.agent", { name })
    : tr("mobile.a11y.agentPlain");
  const inset = Math.round(size * PHOTO_INSET);
  const isDoug = "bot" in bot && bot.bot === "doug";
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} style={{ width: size, height: size }}>
      {photo && !failed ? (
        <Image
          source={photo}
          onError={() => setFailed(true)}
          resizeMode="cover"
          accessibilityIgnoresInvertColors
          style={[
            styles.photo,
            {
              top: inset,
              left: inset,
              width: size - inset * 2,
              height: size - inset * 2,
              borderRadius: radius ?? size * PHOTO_RADIUS,
              opacity: bodyless ? 0.4 : 1,
            },
          ]}
        />
      ) : isDoug && size >= LIVE_DOUG ? (
        // Doug's face everywhere is DougBot's official logo (the redesign's rule 6); the other agents keep theirs. Big
        // enough to see, it lives (docs/adr/doug-0060-animations.md): he blinks now and then, thinks while he works.
        <DougFace size={size} face={dougFaceOfMode(mode)} alive={!bodyless} />
      ) : isDoug ? (
        <DougLogo size={size} />
      ) : (
        <SvgXml xml={xml} width={size} height={size} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({ photo: { position: "absolute" } });

/**
 * From this size the Doug's face moves (a header, a profile, a list's row); smaller (a message's 24, a chip) he stays
 * the still logo: a Skia canvas per message would cost a scrolling chat frames for a blink nobody sees.
 */
const LIVE_DOUG = 32;

/** The Doug's face for an agent's mode: thinking while he works, asleep at rest, else idle (his own blinks). */
function dougFaceOfMode(mode: AgentMode): DougFaceName {
  if (mode === "run" || mode === "think") return "thinking";
  if (mode === "sleep") return "sleeping";
  return "idle";
}

/** An agent's face: its photo or its DougBot (see `AgentAvatarView`). */
export const AgentAvatar = memo(
  AgentAvatarView,
  (a, b) =>
    a.size === b.size &&
    a.mode === b.mode &&
    a.name === b.name &&
    a.expression === b.expression &&
    a.bodyless === b.bodyless &&
    a.radius === b.radius &&
    a.agent.color === b.agent.color &&
    a.agent.id === b.agent.id &&
    a.agent.name === b.agent.name &&
    a.agent.handle === b.agent.handle &&
    a.agent.role === b.agent.role &&
    a.agent.photo === b.agent.photo,
);
