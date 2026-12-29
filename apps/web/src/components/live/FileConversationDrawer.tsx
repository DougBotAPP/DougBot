import type { LiveKind } from "@dougbot/client";
import { type KeyboardEvent, lazy, type PointerEvent, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ChannelSkeleton } from "@/chat/ChannelSkeleton";
import { useOrg } from "@/components/org-context";
import { SidePanel } from "@/components/SidePanel";
import { nearerEsc } from "@/hooks/useEscClose";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { clampTalk, TALK_MAX, TALK_MIN, talkMax } from "./file-conversation-width";

import "@/components/threads/threads.css";
import "@/pages/issues.css";

const LazyThreadPage = lazy(() => import("@/pages/ThreadPage").then((m) => ({ default: m.ThreadPage })));

/** An arrow key's step. */
const TALK_STEP = 16;

export function FileConversationDrawer({
  kind,
  rootId,
  docked,
  focusMessageId,
  onClose,
}: {
  kind: LiveKind;
  rootId: string | null;
  docked: boolean;
  focusMessageId?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const label = t(`live.conversation.title.${kind}` as "live.conversation.title.file");
  const body = rootId ? (
    <Suspense fallback={<ChannelSkeleton thread panel />}>
      <LazyThreadPage threadId={rootId} focusMessageId={focusMessageId} onClose={onClose} escInside={docked} />
    </Suspense>
  ) : (
    <ChannelSkeleton thread panel />
  );
  if (!docked) {
    return (
      <SidePanel label={label} onClose={onClose}>
        {body}
      </SidePanel>
    );
  }
  // First, before the composer's own keys, as a panel's Esc is (`useEscClose`), but only from inside it.
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented || nearerEsc(e.nativeEvent)) return;
    e.preventDefault();
    onClose();
  };
  // Hung from the work area (the page's own box runs an entrance that would hold a fixed panel inside it).
  const work = document.querySelector<HTMLElement>(".shell__work");
  return createPortal(
    <>
      {work && <TalkGrip work={work} />}
      <aside className="thread-panel lf-talk" aria-label={label} onKeyDownCapture={onKey}>
        {body}
      </aside>
    </>,
    work ?? document.body,
  );
}

/**
 * The handle on the docked conversation's left edge (ADR 0199): dragged, the conversation takes that width and the
 * file beside it follows as it moves; ←/→ change it a step, Home and End go to the narrowest and the widest, a double
 * click gives back the default (`--lf-talk-w` in live.css). The width is the person's, kept per person and workspace,
 * and set on the work area, whose right padding keeps the file clear of it.
 */
function TalkGrip({ work }: { work: HTMLElement }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const key = `${STORAGE_KEYS.liveTalkWidth}.${me.user.id}.${org.id}`;
  const [saved, setSaved] = useState<number | null>(() => readWidth(storage.get(key)));
  const [shown, setShown] = useState<number | null>(null);
  const drag = useRef<{ pointer: number; x: number; from: number; to: number } | null>(null);
  const frame = useRef(0);
  const now = () => talkWidth(work);
  const show = (width: number | null) => showTalkWidth(work, width);

  // The person's width while docked (within what the window allows now, again as it resizes); the default after.
  useEffect(() => {
    const apply = () => {
      if (drag.current) return;
      showTalkWidth(work, saved === null ? null : clampTalk(saved));
      setShown(talkWidth(work));
    };
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      cancelAnimationFrame(frame.current);
      showTalkWidth(work, null);
    };
  }, [saved, work]);

  const save = (width: number | null) => {
    if (width === null) storage.remove(key);
    else storage.set(key, String(width));
    setSaved(width);
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const from = now();
    drag.current = { pointer: e.pointerId, x: e.clientX, from, to: from };
    e.currentTarget.dataset.active = "";
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    // The handle is the panel's left edge: leftwards widens it.
    const to = clampTalk(d.from + d.x - e.clientX);
    if (to === d.to) return;
    d.to = to;
    e.currentTarget.setAttribute("aria-valuenow", String(to));
    // One layout a frame, however fast the pointer reports.
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => show(to));
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    delete e.currentTarget.dataset.active;
    cancelAnimationFrame(frame.current);
    if (d.to === d.from) return;
    show(d.to);
    save(d.to);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next =
      e.key === "ArrowLeft"
        ? now() + TALK_STEP
        : e.key === "ArrowRight"
          ? now() - TALK_STEP
          : e.key === "Home"
            ? TALK_MIN
            : e.key === "End"
              ? talkMax()
              : null;
    if (next === null) return;
    e.preventDefault();
    const width = clampTalk(next);
    show(width);
    save(width);
  };
  const label = t("live.conversation.resize");
  return (
    // biome-ignore lint/a11y/useSemanticElements: a separator that moves is a control with a value, which `hr` is not.
    <div
      className="lf-talk-grip"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={shown ?? undefined}
      aria-valuemin={TALK_MIN}
      aria-valuemax={TALK_MAX}
      title={t("live.conversation.resizeHint")}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => save(null)}
      onKeyDown={onKeyDown}
    />
  );
}

/** The docked conversation's width on screen now. */
const talkWidth = (work: HTMLElement) =>
  Math.round(work.querySelector<HTMLElement>(":scope > .lf-talk")?.getBoundingClientRect().width ?? TALK_MIN);

/** Sets the conversation's width on the work area (`--lf-talk-w`: the panel's width and the room kept for it). */
function showTalkWidth(work: HTMLElement, width: number | null) {
  if (width === null) work.style.removeProperty("--lf-talk-w");
  else work.style.setProperty("--lf-talk-w", `${width}px`);
}

/** A stored width, or null for none (or one that isn't a width). */
function readWidth(value: string | null): number | null {
  const width = value === null ? Number.NaN : Number(value);
  return Number.isFinite(width) && width > 0 ? Math.round(width) : null;
}
