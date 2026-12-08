import { ImageFormat, Skia } from "@shopify/react-native-skia";
import { type AgenteParaBot, botDoAgente, corDoBot, svgDoBot } from "@/brand/bots";
import { agentLook } from "@/features/shared/logic";
import { FACE_LOOKS, type FaceLook, faceFile, liveColor } from "./logic";
import { liveActivities } from "./native";

/** The face's size in pixels: the lock screen draws it at 44 points, at 3x. */
const FACE_PX = 132;

/** An agent of the app's lists as the avatar kit draws it: its look as the person picked it, the Doug as the Doug. */
export function liveAgentOf(agent: {
  id: string;
  name: string;
  handle: string;
  role?: string | null;
  builtin?: string | null;
  appearance?: unknown;
}): AgenteParaBot {
  const look = agentLook(agent);
  return {
    name: agent.name,
    handle: agent.handle,
    role: agent.role ?? null,
    builtin: agent.builtin ?? null,
    id: agent.id,
    look: look.shape ? { shape: look.shape, color: look.color, eyes: look.eyes, accessory: look.accessory } : null,
  };
}

/** The agent's face as a PNG (base64), drawn with Skia from the avatar kit, in a look and for a theme; null: no face. */
export function liveFace(agent: AgenteParaBot, look: FaceLook = "ok", dark = true): string | null {
  try {
    const svgText = svgDoBot({ ...botDoAgente(agent), tamanho: FACE_PX, estado: look, claro: !dark }).replace(
      /\swidth="[\d.]+"\s+height="[\d.]+"/,
      ` width="${FACE_PX}" height="${FACE_PX}"`,
    );
    const svg = Skia.SVG.MakeFromString(svgText);
    const surface = Skia.Surface.Make(FACE_PX, FACE_PX);
    let snapshot: ReturnType<NonNullable<typeof surface>["makeImageSnapshot"]> | null = null;
    try {
      if (!svg || !surface) return null;
      surface.getCanvas().drawSvg(svg, FACE_PX, FACE_PX);
      surface.flush();
      snapshot = surface.makeImageSnapshot();
      return snapshot.encodeToBase64(ImageFormat.PNG, 100) || null;
    } finally {
      snapshot?.dispose();
      surface?.dispose();
      svg?.dispose();
    }
  } catch {
    return null;
  }
}

/** The agent's own color, as the widget reads it. */
export const liveAgentColor = (agent: AgenteParaBot) => liveColor(corDoBot(botDoAgente(agent)));

/** Agents whose faces this launch already drew (with their look): a changed look draws them again. */
const drawn = new Map<string, string>();

/**
 * Leaves an agent's faces in the app group for the widget: every look the activity may show, for both themes. Drawn
 * once a launch (and again when its look changed), a few at a time so the screen never stutters.
 */
export async function leaveFaces(agentId: string, agent: AgenteParaBot | null): Promise<void> {
  if (!agent) return;
  const key = JSON.stringify([agent.name, agent.handle, agent.role, agent.builtin, agent.look]);
  if (drawn.get(agentId) === key) return;
  drawn.set(agentId, key);
  for (const look of FACE_LOOKS) {
    for (const dark of [true, false]) {
      const file = faceFile(agentId, look, dark);
      const png = file ? liveFace(agent, look, dark) : null;
      if (file && png) liveActivities.saveFace(file, png);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
