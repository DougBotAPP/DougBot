import { useVideoTemplates, type VideoTemplateView } from "@dougbot/client";
import { Chip, Dialog, DialogBody, EmptyState, Spinner } from "@dougbot/ui";
import { videoTemplatePosterUrl } from "@dougbot/ui/blocks/spec";
import { useEffect, useRef, useState } from "react";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useReviewWords } from "./words";
import "./timeline-studio.css";

/*
 * Sony's editing styles (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md), the same list the agent shows
 * in a chat before it edits: each with its moving preview, its shape, what it suits and the techniques it uses. A
 * person picks one by asking Sony in any conversation, so the gallery only shows.
 *
 * Cards rest on static first-frame posters and only swap to the animated WebP while hovered, keyboard-focused or
 * tapped on touch (never when `prefers-reduced-motion: reduce` matches), keeping idle network and CPU decoding at zero.
 */

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  return reduced;
}

function StyleCard({
  style,
  w,
  active,
  reducedMotion,
  onActivate,
  onDeactivate,
  onToggleTouch,
}: {
  style: VideoTemplateView;
  w: ReturnType<typeof useReviewWords>;
  active: boolean;
  reducedMotion: boolean;
  onActivate: () => void;
  onDeactivate: () => void;
  onToggleTouch: () => void;
}) {
  const aspect =
    style.aspect ?? (style.resolution && style.resolution.width > style.resolution.height ? "16:9" : "9:16");
  const summary = style.summary ?? style.description;
  const posterUrl = style.previewUrl ? videoTemplatePosterUrl(style.previewUrl) : "";
  const animate = Boolean(style.previewUrl) && active && !reducedMotion;
  return (
    <li
      className="vr-style"
      data-aspect={aspect}
      // Keyboard users tab through style cards to preview their animated WebP without a pointer.
      // biome-ignore lint/a11y/noNoninteractiveTabindex: see above
      tabIndex={0}
      onMouseEnter={onActivate}
      onMouseLeave={onDeactivate}
      onFocus={onActivate}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onDeactivate();
      }}
      onTouchStart={onToggleTouch}
    >
      <span className="vr-style__preview">
        {style.previewUrl ? (
          <img
            src={animate ? style.previewUrl : posterUrl}
            alt={w.templates.preview(style.name)}
            loading="lazy"
            decoding="async"
          />
        ) : null}
        <span className="vr-style__aspect">{aspect}</span>
      </span>
      <span className="vr-style__words">
        <span className="vr-style__name">{style.name}</span>
        {summary && <span className="vr-style__summary">{summary}</span>}
        {style.bestFor && (
          <span className="vr-style__best">
            <b>{w.templates.bestFor}:</b> {style.bestFor}
          </span>
        )}
        {style.tags && style.tags.length > 0 && (
          <span className="vr-style__tags">
            {style.tags.map((tag) => (
              <Chip key={tag}>{tag}</Chip>
            ))}
          </span>
        )}
      </span>
    </li>
  );
}

export function TemplateGalleryDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { org } = useOrg();
  const w = useReviewWords();
  const styles = useVideoTemplates(org.id, open);
  const list = styles.data ?? [];
  const [activeId, setActiveId] = useState<string | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const lastTouchAt = useRef(0);
  useEffect(() => {
    if (!open) setActiveId(null);
  }, [open]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={w.templates.title}
      description={w.templates.description}
      closeLabel={w.templates.close}
      width={720}
      className="vr-styles-dialog"
    >
      <DialogBody>
        {styles.isError && <ErrorState error={styles.error} onRetry={() => void styles.refetch()} />}
        {styles.isPending && styles.fetchStatus !== "idle" && <Spinner />}
        {(styles.isSuccess || styles.fetchStatus === "idle") && !styles.isError && list.length === 0 && (
          <EmptyState size="panel" icon="video" title={w.templates.empty}>
            {w.templates.hint}
          </EmptyState>
        )}
        {list.length > 0 && (
          <>
            <ul className="vr-styles">
              {list.map((style) => (
                <StyleCard
                  key={style.id}
                  style={style}
                  w={w}
                  active={activeId === style.id}
                  reducedMotion={reducedMotion}
                  onActivate={() => {
                    if (Date.now() - lastTouchAt.current > 400) setActiveId(style.id);
                  }}
                  onDeactivate={() => setActiveId((cur) => (cur === style.id ? null : cur))}
                  onToggleTouch={() => {
                    lastTouchAt.current = Date.now();
                    setActiveId((cur) => (cur === style.id ? null : style.id));
                  }}
                />
              ))}
            </ul>
            <p className="vr-styles__hint">{w.templates.hint}</p>
          </>
        )}
      </DialogBody>
    </Dialog>
  );
}
