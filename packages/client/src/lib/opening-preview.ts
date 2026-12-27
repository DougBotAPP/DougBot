import type { BlockViewPart, OpeningCut } from "@dougbot/ui/blocks/spec";
import { useCallback, useMemo, useState } from "react";

export type OpeningPart = Extract<BlockViewPart, { kind: "hooks" }>;

export interface OpeningProps {
  part: OpeningPart;
  busy: boolean;
  said: ReadonlySet<string>;
  onUse: (key: string, text: string, index: number) => void;
}

const secondsFormatters = new Map<string, Intl.NumberFormat>();

/** Formats a clip duration in seconds using a cached `Intl.NumberFormat` per locale. */
export function formatOpeningSeconds(ms: number, locale: string): string {
  let formatter = secondsFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    if (secondsFormatters.size >= 32) secondsFormatters.clear();
    secondsFormatters.set(locale, formatter);
  }
  return `${formatter.format(ms / 1000 || 0)} s`;
}

export function sourceKey(cut: OpeningCut) {
  return `${cut.artifactId}@${cut.version}`;
}

export function cutDuration(cut: OpeningCut) {
  return cut.sourceOutMs - cut.sourceInMs;
}

export function fitsVideo(cut: OpeningCut, seconds: number) {
  return seconds > 0 && cut.sourceInMs < seconds * 1000 && cut.sourceOutMs <= seconds * 1000 + 50;
}

function cue(index: number, shot: number, take: number, playing: boolean) {
  return { index, shot, take, playing, ended: false, failed: false, progress: 0 };
}

export function useOpeningPreview({ part, busy, said, onUse }: OpeningProps, locale: string) {
  const [state, set] = useState(() =>
    cue(
      Math.max(
        0,
        part.items.findIndex((item) => item.selected),
      ),
      0,
      0,
      false,
    ),
  );
  const { index, shot, take, playing, ended, failed } = state;
  const item = part.items[index];
  const cuts = item?.cuts;
  const cut = cuts?.[shot];
  const count = cuts?.length ?? 0;
  const next = useCallback(() => {
    set((prev) => {
      if (prev.take !== take || !prev.playing) return prev;
      return prev.shot + 1 < count
        ? cue(prev.index, prev.shot + 1, take + 1, true)
        : { ...prev, ended: true, playing: false, progress: 1 };
    });
  }, [take, count]);
  const fail = useCallback(() => {
    set((prev) => (prev.take !== take || prev.failed ? prev : { ...prev, playing: false, failed: true }));
  }, [take]);
  const tick = useCallback(
    (seconds: number) => {
      if (!cut) return;
      const elapsed = seconds * 1000 - cut.sourceInMs;
      if (elapsed >= cutDuration(cut)) return next();
      const progress = Math.max(0, (Math.floor(elapsed / 80) * 80) / cutDuration(cut));
      set((prev) => (prev.take === take && prev.playing && prev.progress !== progress ? { ...prev, progress } : prev));
    },
    [cut, next, take],
  );
  const pause = useCallback(() => set((prev) => (prev.playing ? { ...prev, playing: false } : prev)), []);
  const pt = locale.startsWith("pt");
  const meta = useMemo(() => {
    if (!cuts) return null;
    let length = 0;
    const baseSegments = cuts.map((clip, position) => {
      const duration = cutDuration(clip);
      const time = formatOpeningSeconds(duration, locale);
      length += duration;
      return {
        end: length,
        duration,
        time,
        label: clip.label,
        description: `${position + 1}. ${clip.label} · ${time}`,
      };
    });
    const total = formatOpeningSeconds(length, locale);
    const words = {
      title: part.label || (pt ? "Escolha a abertura" : "Choose an opening"),
      preview: pt ? `Prévia sem som · ${total}` : `Silent preview · ${total}`,
      use: pt ? "Usar esta abertura" : "Use this opening",
      error: pt ? "Não consegui tocar este trecho." : "This clip couldn't play.",
      retry: pt ? "Tentar de novo" : "Try again",
    };
    return { baseSegments, total, words };
  }, [cuts, part.label, locale, pt]);
  const following = cuts?.[shot + 1];
  const clips = useMemo(
    () => (cut ? (following && sourceKey(following) !== sourceKey(cut) ? [cut, following] : [cut]) : []),
    [cut, following],
  );
  if (!item || !cuts || !cut || !meta) return null;
  const key = `${part.key}.opening.${item.letter}`;
  const chosen = said.has(key);
  const segments = meta.baseSegments.map((seg, position) => ({
    ...seg,
    progress: position < shot ? 1 : position === shot ? state.progress : 0,
  }));
  return {
    ...state,
    item,
    cut,
    clips,
    segments,
    chosen,
    words: meta.words,
    total: meta.total,
    tick,
    next,
    fail,
    pause,
    choose: (option: number, play: boolean) => set(cue(option, 0, take + 1, play)),
    seek: (position: number) => set(cue(index, position, take + 1, playing)),
    toggle: () =>
      set(ended || failed ? cue(index, failed ? shot : 0, take + 1, true) : { ...state, playing: !playing }),
    use: () => {
      if (busy || failed || chosen) return;
      pause();
      onUse(
        key,
        pt
          ? `Use a abertura ${item.letter}: “${item.text}”. Exporte só essa versão, sem publicar.`
          : `Use opening ${item.letter}: “${item.text}”. Export only this version, without publishing.`,
        index,
      );
    },
  };
}

export type OpeningPreview = NonNullable<ReturnType<typeof useOpeningPreview>>;
