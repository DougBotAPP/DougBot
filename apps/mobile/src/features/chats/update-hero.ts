import type { ServerUpdate, ServerUpdateNotice } from "@dougbot/client";
import { latestLabel } from "@dougbot/client/lib/server-outdated";
import type { DougFaceName } from "@dougbot/ui/motion/doug-face";

/**
 * Pure logic, localized copy, session dismissal store, and UI-thread overscroll math for Conversas' `UpdateHero` card.
 */

export interface UpdateHeroWords {
  badge: string;
  title: (version: string) => string;
  /** The card shows only while the server is behind: never words that say it already has the new one. */
  subtitleDefault: string;
  subtitlePinned: string;
  subtitleUpdating: string;
  subtitleFailed: string;
  update: string;
  updating: string;
  later: string;
  whatsNew: string;
  hideNotes: string;
}

const WORDS: Record<"pt" | "en", UpdateHeroWords> = {
  pt: {
    badge: "Nova versão",
    title: (version) => (version ? `DougBot ${version} chegou` : "Nova versão do DougBot"),
    subtitleDefault: "Seu servidor ainda não está nela. Atualize para receber as novidades.",
    subtitlePinned: "Seu servidor está preso numa versão anterior e não muda sozinho.",
    subtitleUpdating: "Atualizando seu servidor agora",
    subtitleFailed: "Não foi possível atualizar agora",
    update: "Atualizar",
    updating: "Atualizando…",
    later: "Depois",
    whatsNew: "Novidades",
    hideNotes: "Ocultar",
  },
  en: {
    badge: "New release",
    title: (version) => (version ? `DougBot ${version} is here` : "New DougBot release"),
    subtitleDefault: "Your server doesn't run it yet. Update to get what's new.",
    subtitlePinned: "Your server is held on an earlier version and won't change by itself.",
    subtitleUpdating: "Updating your server now",
    subtitleFailed: "Could not update right now",
    update: "Update",
    updating: "Updating…",
    later: "Later",
    whatsNew: "What's new",
    hideNotes: "Hide",
  },
};

export function updateHeroWords(lang: string | undefined): UpdateHeroWords {
  return lang?.toLowerCase().startsWith("pt") ? WORDS.pt : WORDS.en;
}

const dismissed = new Set<string>();

export function dismissUpdateHero(key: string): void {
  if (key) dismissed.add(key);
}

export function isUpdateHeroDismissed(key: string): boolean {
  return dismissed.has(key);
}

export function resetUpdateHeroDismissed(): void {
  dismissed.clear();
}

export interface UpdateHeroModel {
  key: string;
  version: string;
  notes: readonly string[];
  canOneClick: boolean;
  state: "idle" | "requested" | "updating" | "failed";
  guideUrl: string | null;
  command: string | null;
  /** `DOUGBOT_IMAGE` holds the server on a version: the words over the command say so. */
  pinned?: boolean;
}

/**
 * Resolves the unified Update Hero model from `me.updateAvailable` (notice for owners/admins) and
 * `useServerUpdate()` (live updater state & commit list). Returns `null` when nothing is pending or the notice was
 * deferred for this session.
 */
export function resolveUpdateHero(input: {
  notice?: ServerUpdateNotice | null;
  serverUpdate?: ServerUpdate | null;
  locale: string;
  dismissedKeys?: ReadonlySet<string>;
}): UpdateHeroModel | null {
  const { notice, serverUpdate, locale, dismissedKeys = dismissed } = input;
  const liveAvailable = Boolean(
    serverUpdate &&
      (serverUpdate.available ||
        serverUpdate.state === "requested" ||
        serverUpdate.state === "updating" ||
        serverUpdate.state === "failed"),
  );
  if (!notice && !liveAvailable) return null;
  if (serverUpdate?.state === "done") return null;

  const key = notice?.latest.commit || serverUpdate?.latest || notice?.latest.version || "latest";
  if (dismissedKeys.has(key)) return null;

  const version = notice ? latestLabel(notice, locale) : serverUpdate?.latest ? serverUpdate.latest.slice(0, 7) : "";

  const rawNotes = notice?.notes && notice.notes.length > 0 ? notice.notes : (serverUpdate?.changes ?? []);
  const notes = [...new Set(rawNotes.map((n) => n.trim()).filter(Boolean))].slice(0, 6);

  const state: UpdateHeroModel["state"] =
    serverUpdate?.state === "requested" || serverUpdate?.state === "updating" || serverUpdate?.state === "failed"
      ? serverUpdate.state
      : "idle";

  return {
    key,
    version,
    notes,
    canOneClick: Boolean(serverUpdate?.updater && (serverUpdate.available || state !== "idle")),
    state,
    guideUrl: notice?.howTo.guideUrl ?? null,
    command: notice?.howTo.command ?? null,
    ...(notice?.howTo.pinned ? { pinned: true } : {}),
  };
}

/** The line under the title: what the server is doing about the new version, as it stands. */
export function heroSubtitle(w: UpdateHeroWords, now: { updating: boolean; failed: boolean; pinned?: boolean }) {
  if (now.updating) return w.subtitleUpdating;
  if (now.failed) return w.subtitleFailed;
  return now.pinned ? w.subtitlePinned : w.subtitleDefault;
}

export interface HeroOverscrollFrame {
  pull: number;
  glowExtra: number;
  dougLift: number;
  happy: boolean;
  lookY: number;
  face: DougFaceName;
}

/**
 * UI-thread worklet mapping `TabScreen`'s negative pull-to-refresh `y` offset onto the `UpdateHero` card:
 * extends top lime glow cleanly with zero seam and makes Doug look up and squint/smile happily past 26pt.
 */
export function heroOverscroll(y: number, reduced = false): HeroOverscrollFrame {
  "worklet";
  if (reduced || typeof y !== "number" || !Number.isFinite(y) || y >= 0) {
    return { pull: 0, glowExtra: 0, dougLift: 0, happy: false, lookY: 0, face: "idle" };
  }
  const depth = -y;
  const pull = Math.min(1, depth / 84);
  const happy = depth >= 26;
  return {
    pull,
    glowExtra: Math.min(48, depth * 0.45),
    dougLift: -Math.min(8, pull * 8),
    happy,
    lookY: -pull * 0.35,
    face: happy ? "happy" : "idle",
  };
}
