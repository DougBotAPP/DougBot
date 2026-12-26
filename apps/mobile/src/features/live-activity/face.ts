import { ImageFormat, Skia, type SkSurface } from "@shopify/react-native-skia";
import { File, Paths } from "expo-file-system";
import { type AgenteParaBot, botDoAgente, corDoBot, svgDoBot } from "@/brand/bots";
import { agentLook } from "@/features/shared/logic";
import { FACE_LOOKS, type FaceLook, faceFile, liveColor } from "./logic";
import { liveActivities } from "./native";

/** The face's size in pixels: the lock screen draws it at 44 points, at 3x. */
const FACE_PX = 132;
const CLEAR_TRANSPARENT = Skia.Color("transparent");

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

/** Draws one face onto an existing Skia surface (cleared before drawing) and encodes it as base64 PNG. */
function renderFaceOnSurface(
  surface: SkSurface,
  baseBot: ReturnType<typeof botDoAgente>,
  look: FaceLook,
  dark: boolean,
): string | null {
  let svg: ReturnType<typeof Skia.SVG.MakeFromString> = null;
  let snapshot: ReturnType<SkSurface["makeImageSnapshot"]> | null = null;
  try {
    const svgText = svgDoBot({ ...baseBot, tamanho: FACE_PX, estado: look, claro: !dark }).replace(
      /\swidth="[\d.]+"\s+height="[\d.]+"/,
      ` width="${FACE_PX}" height="${FACE_PX}"`,
    );
    svg = Skia.SVG.MakeFromString(svgText);
    if (!svg) return null;
    const canvas = surface.getCanvas();
    canvas.clear(CLEAR_TRANSPARENT);
    canvas.drawSvg(svg, FACE_PX, FACE_PX);
    surface.flush();
    snapshot = surface.makeImageSnapshot();
    return snapshot.encodeToBase64(ImageFormat.PNG, 100) || null;
  } catch {
    return null;
  } finally {
    snapshot?.dispose();
    svg?.dispose();
  }
}

/** The agent's face as a PNG (base64), drawn with Skia from the avatar kit, in a look and for a theme; null: no face. */
export function liveFace(agent: AgenteParaBot, look: FaceLook = "ok", dark = true): string | null {
  try {
    const surface = Skia.Surface.Make(FACE_PX, FACE_PX);
    if (!surface) return null;
    try {
      return renderFaceOnSurface(surface, botDoAgente(agent), look, dark);
    } finally {
      surface.dispose();
    }
  } catch {
    return null;
  }
}

/** The agent's own color, as the widget reads it. */
export const liveAgentColor = (agent: AgenteParaBot) => liveColor(corDoBot(botDoAgente(agent)));

/** Agents whose faces are already saved (in memory and persisted across launches in cache), keyed by look hash. */
const drawn = new Map<string, string>();
let persistedLoaded = false;

function hashCacheFile(): File | null {
  try {
    return new File(Paths.cache, "live-face-hashes.json");
  } catch {
    return null;
  }
}

function loadPersistedHashes(): void {
  if (persistedLoaded) return;
  persistedLoaded = true;
  const file = hashCacheFile();
  if (!file?.exists) return;
  try {
    const parsed = JSON.parse(file.textSync()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [id, hash] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof hash === "string" && !drawn.has(id)) drawn.set(id, hash);
      }
    }
  } catch {
    // Ignore corrupt cache file; faces will be re-rasterized cleanly.
  }
}

function savePersistedHashes(): void {
  const file = hashCacheFile();
  if (!file) return;
  try {
    file.write(JSON.stringify(Object.fromEntries(drawn)));
  } catch {
    // Best-effort cache write.
  }
}

/**
 * Leaves an agent's faces in the app group for the widget: every look the activity may show, for both themes. Reuses
 * a single `Skia.Surface` across all 8 variants, writes asynchronously off the JS thread, and persists the look hash
 * in cache so cold launches skip rasterization for unchanged looks.
 */
export async function leaveFaces(agentId: string, agent: AgenteParaBot | null): Promise<void> {
  if (!agent) return;
  loadPersistedHashes();
  const key = JSON.stringify([agent.name, agent.handle, agent.role, agent.builtin, agent.look]);
  if (drawn.get(agentId) === key) return;
  drawn.set(agentId, key);
  const surface = Skia.Surface.Make(FACE_PX, FACE_PX);
  if (!surface) return;
  const baseBot = botDoAgente(agent);
  let savedAny = false;
  let failedAny = false;
  try {
    for (const look of FACE_LOOKS) {
      const writes: Promise<boolean>[] = [];
      for (const dark of [true, false]) {
        const file = faceFile(agentId, look, dark);
        const png = file ? renderFaceOnSurface(surface, baseBot, look, dark) : null;
        if (file && png) writes.push(liveActivities.saveFace(file, png));
      }
      if (writes.length > 0) {
        const results = await Promise.all(writes);
        for (const ok of results) {
          if (ok) savedAny = true;
          else failedAny = true;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    surface.dispose();
  }
  if (savedAny && !failedAny) savePersistedHashes();
}
