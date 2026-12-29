import {
  type BlockView,
  type BlockViewPart,
  type BlockWords,
  compileBlock,
  isApprovalAction,
  parseBlockSpec,
  type SlideEdit,
  viewBlock,
} from "@dougbot/ui/blocks/spec";
import { useEffect, useMemo, useRef, useState } from "react";
import { useBlockAct, useBlockReply, useBlockValues } from "../api/queries";

type Part<K extends BlockViewPart["kind"]> = Extract<BlockViewPart, { kind: K }>;
type Values = ReturnType<typeof useBlockValues>;

function caption(parts: BlockViewPart[]): string | undefined {
  for (const p of parts) {
    if (p.kind === "copy") return p.text;
    if ("parts" in p) {
      const first = caption(p.parts);
      if (first !== undefined) return first;
    }
  }
}

export function useSpecBlock(
  orgId: string,
  id: string,
  version: number,
  raw: unknown,
  { locale, thousand }: BlockWords,
) {
  const blockIdentity = useMemo(() => ({ id, version }), [id, version]);
  const compiled = useMemo(() => {
    try {
      return compileBlock(parseBlockSpec(raw));
    } catch {
      return null;
    }
  }, [raw]);
  const values = useBlockValues(orgId, id, version);
  const view = useMemo(
    () => (compiled ? viewBlock(compiled, values.state, { locale, thousand }) : null),
    [compiled, values.state, locale, thousand],
  );
  const firstCopy = useMemo(() => (view ? (caption(view.parts) ?? "") : ""), [view]);
  return { blockIdentity, compiled, values, view, firstCopy };
}

export type SayFn = (key: string, text: string, label?: string, approves?: boolean, openingIndex?: number) => void;

/** Only the studio part's own approval button advances its work. */
export function approving<T extends { say: SayFn }>(copy: T, key: string, label: string) {
  return {
    ...copy,
    say: (k: string, text: string) => copy.say(k, text, k === key ? label : undefined, k === key ? true : undefined),
  };
}

type Receipt = { open?: boolean; sent?: { text: string; at: string }; said?: ReadonlySet<string> };
const kept = new Map<string, Receipt>();
const none: ReadonlySet<string> = new Set();

/** Keep the person's receipts across list remounts. The approval settles before the reply starts the agent's run. */
export function useBlockActions(
  orgId: string,
  id: string,
  version: number,
  viewer: string | undefined,
  view: BlockView | null,
  {
    uuid,
    approve,
    tap,
    success,
    sendFailed,
    actFailed,
  }: {
    uuid: () => string;
    approve?: (key: string, text: string, label?: string) => Promise<void>;
    tap?: () => void;
    success?: () => void;
    sendFailed: () => void;
    actFailed: () => void;
  },
) {
  const blockKey = JSON.stringify([orgId, viewer, id, version]);
  const reply = useBlockReply(orgId, id);
  const acting = useBlockAct(orgId, id);
  const saying = useRef(false);
  const pressing = useRef(false);
  const [, refresh] = useState(0);
  const { open = false, sent, said = none } = kept.get(blockKey) ?? {};
  const remember = (patch: Receipt) => {
    kept.set(blockKey, { ...kept.get(blockKey), ...patch });
    refresh((n) => n + 1);
  };
  const openWhole = () => {
    tap?.();
    remember({ open: true });
  };
  // The pending flag only becomes visible on the next render. Lock synchronously even for two presses in one frame.
  const post = async (text: string, key?: string, openingIndex?: number, before?: () => Promise<void>) => {
    if (reply.isPending || saying.current) return false;
    saying.current = true;
    try {
      if (before) await before();
      await reply.mutateAsync({
        text,
        clientId: uuid(),
        opening: openingIndex === undefined ? undefined : { version, index: openingIndex },
      });
      if (key !== undefined) {
        remember({ said: new Set(kept.get(blockKey)?.said).add(key) });
        success?.();
      }
      return true;
    } catch {
      sendFailed();
      return false;
    } finally {
      saying.current = false;
    }
  };
  const send = async () => {
    if (!view?.send?.ready || reply.isPending || saying.current) return;
    tap?.();
    const text = view.send.text;
    if (await post(text)) remember({ sent: { text, at: new Date().toISOString() } });
  };
  const say: SayFn = (key, text, label, approves, openingIndex) => {
    if (reply.isPending || saying.current) return;
    tap?.();
    const before =
      approve && (approves ?? isApprovalAction(label ?? "", text)) ? () => approve(key, text, label) : undefined;
    void post(text, key, openingIndex, before);
  };
  const act = (name: string) => {
    if (acting.isPending || pressing.current) return;
    pressing.current = true;
    tap?.();
    acting.mutate(name, {
      onSuccess: success,
      onError: actFailed,
      onSettled: () => {
        pressing.current = false;
      },
    });
  };
  const note = (text: string) => post(text);
  return {
    open,
    openWhole,
    said,
    say,
    send,
    act,
    note,
    acting,
    busy: reply.isPending,
    sent: sent && sent.text === view?.send?.text ? sent : null,
  };
}

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Only edited fields override the live title, copy or artwork supplied by the selected hook. */
export function slideEdits(part: Part<"slides">, values: Pick<Values, "state" | "set">) {
  const updateSlide = (index: number, patch?: SlideEdit) => {
    const base = part.items[index];
    if (!base) return;
    const edits = { ...record(values.state[part.stateKey]) };
    const delta: SlideEdit = {};
    if (patch) {
      const prev = record(edits[index]);
      const title = patch.title ?? (typeof prev.title === "string" ? prev.title : base.title),
        text = patch.text ?? (typeof prev.text === "string" ? prev.text : base.text),
        art = patch.art ?? (typeof prev.art === "string" ? prev.art : base.art);
      if (title !== base.baseTitle) delta.title = title;
      if (text !== base.baseText) delta.text = text;
      if (art !== base.baseArt) delta.art = art;
    }
    if (Object.keys(delta).length) edits[index] = delta;
    else delete edits[index];
    values.set({ [part.stateKey]: edits });
  };
  return { updateSlide, resetSlide: (index: number) => updateSlide(index) };
}

/** Collaborative choices write the current viewer's vote and the selection together. */
export function studioPick(
  p: Part<"hooks"> | Part<"ideas">,
  viewer: { id: string; name: string } | null,
  value: string,
) {
  const pick =
    p.kind === "hooks"
      ? value
      : p.selectedIds.includes(value)
        ? p.selectedIds.filter((id) => id !== value)
        : [...p.selectedIds, value];
  const patch: Record<string, unknown> = { [p.kind === "hooks" ? p.name : p.stateKey]: pick };
  if (p.collaborative && viewer) patch[p.voteKey] = { ...p.voteMap, [viewer.id]: { name: viewer.name, pick } };
  return patch;
}

export function useTimeline(p: Part<"timeline">, values: Values, selection?: () => void) {
  const [mode, setMode] = useState<"storyboard" | "teleprompter">("storyboard");
  const [copied, setCopied] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [burned, setBurned] = useState(true);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const length = p.items.length;
  useEffect(() => {
    if (!playing || length < 2) return;
    const timer = setInterval(() => setActiveIdx((i) => (i + 1) % length), 1400);
    return () => clearInterval(timer);
  }, [playing, length]);
  const safeIdx = Math.min(activeIdx, Math.max(0, length - 1));
  const progressPct = length ? Math.round(((safeIdx + 1) / length) * 100) : 100;
  const toggleFlag = (idx: number) => {
    selection?.();
    const obj = record(values.state[p.stateKey]);
    const flagged = { ...record(obj.flagged) };
    if (flagged[idx]) delete flagged[idx];
    else flagged[idx] = "1";
    values.set({ [p.stateKey]: { ...obj, flagged } });
  };
  return {
    mode,
    setMode,
    copied,
    setCopied,
    playing,
    setPlaying,
    burned,
    setBurned,
    safeIdx,
    setActiveIdx,
    activeBeat: p.items[safeIdx],
    progressPct,
    toggleFlag,
  };
}
