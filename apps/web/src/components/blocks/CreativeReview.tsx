import { useApi, useExportPanorama } from "@dougbot/client";
import { Button, Icon, Textarea } from "@dougbot/ui";
import {
  type BlockViewPart,
  CREATIVE_LIMITS,
  draggedOffset,
  type PanoramaRect,
  panoramaGeometry,
  type SwapPiece,
} from "@dougbot/ui/blocks/spec";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useNearScreen } from "./near-screen";
import type { StudioSayContext, StudioValues } from "./StudioParts";
import "./creative-review.css";

/**
 * The creative-review parts of a live block (ADR 0113, `@dougbot/ui/blocks/creative-review`): real comments turned
 * into copy arguments, the brand-swap test, behind-the-scenes moments a person approves before use, and a panoramic
 * photo as a continuous carousel exported as real slides. The words are the app's (`creativeReview.*`), the content
 * the agent's, drawn only as text.
 */

type View<K extends string> = Extract<BlockViewPart, { kind: K }>;

function Head({ title, sub, aside }: { title: string; sub?: string; aside?: ReactNode }) {
  return (
    <div className="sb-studio-head">
      <div className="sb-studio-titles">
        <div className="spec-block__eyebrow">{title}</div>
        {sub && <p className="sb-studio-sub">{sub}</p>}
      </div>
      {aside}
    </div>
  );
}

export function CommentProofPart({
  part: p,
  values,
  speak,
}: {
  part: View<"comment_proof">;
  values: StudioValues;
  speak: StudioSayContext;
}) {
  const { t } = useTranslation();
  const sendKey = `${p.key}.send`;
  const said = speak.said.has(sendKey);
  const toggle = (id: string) =>
    values.set({ [p.name]: p.selected.includes(id) ? p.selected.filter((x) => x !== id) : [...p.selected, id] });
  const chosen = p.items.filter((x) => x.selected);
  const send = () =>
    speak.say(
      sendKey,
      t("creativeReview.comments.say", {
        list: chosen.map((x) => `• "${x.quote}" (${x.source}) → ${x.argument}`).join("\n"),
      }),
    );
  return (
    <div className="sb-studio-card sb-cr">
      <Head
        title={p.label || t("creativeReview.comments.title")}
        sub={t("creativeReview.comments.lead")}
        aside={
          <span className="sb-pill" data-tone={chosen.length ? "ok" : undefined}>
            {t("creativeReview.comments.count", { count: chosen.length })}
          </span>
        }
      />
      <ul className="sb-cr__proofs">
        {p.items.map((item) => (
          <li key={item.id} className="sb-cr__proof" data-on={item.selected || undefined}>
            <figure className="sb-cr__quote">
              <span className="sb-cr__label">{t("creativeReview.comments.said")}</span>
              <blockquote className="ac-iconline">
                <Icon name="quote" size={16} className="sb-cr__quote-mark" />
                <p>{item.quote}</p>
              </blockquote>
              <figcaption>{item.author ? `${item.author} · ${item.source}` : item.source}</figcaption>
            </figure>
            <dl className="sb-cr__found">
              <div>
                <dt>{t("creativeReview.comments.benefit")}</dt>
                <dd>{item.benefit}</dd>
              </div>
              <div className="sb-cr__argument">
                <dt>{t("creativeReview.comments.argument")}</dt>
                <dd>{item.argument}</dd>
              </div>
            </dl>
            <Button
              size="sm"
              variant={item.selected ? "primary" : "default"}
              aria-pressed={item.selected}
              onClick={() => toggle(item.id)}
            >
              {item.selected && <Icon name="check" size={16} />}
              {item.selected ? t("creativeReview.comments.picked") : t("creativeReview.comments.pick")}
            </Button>
          </li>
        ))}
      </ul>
      <div className="sb-studio-foot">
        <span className="sb-studio-sub">{chosen.length ? "" : t("creativeReview.comments.none")}</span>
        <Button size="sm" variant="primary" disabled={!chosen.length || speak.busy || said} onClick={send}>
          {said ? t("blocks.said") : t("creativeReview.comments.send")}
        </Button>
      </div>
    </div>
  );
}

function Pieces({ pieces }: { pieces: SwapPiece[] }) {
  return (
    <p className="sb-cr__copy">
      {pieces.map((piece, i) =>
        piece.brand ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one text, in order
          <mark key={i}>{piece.text}</mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one text, in order
          <span key={i}>{piece.text}</span>
        ),
      )}
    </p>
  );
}

export function BrandSwapPart({
  part: p,
  values,
  speak,
}: {
  part: View<"brand_swap">;
  values: StudioValues;
  speak: StudioSayContext;
}) {
  const { t } = useTranslation();
  const sendKey = `${p.key}.send`;
  const said = speak.said.has(sendKey);
  const askId = useId();
  const typed = typeof values.state[p.name] === "string" ? (values.state[p.name] as string) : "";
  const differential = p.asks ? typed.trim() : p.differential;
  const send = () =>
    speak.say(sendKey, t(p.asks ? "creativeReview.swap.say" : "creativeReview.swap.sayKeep", { text: differential }));
  return (
    <div className="sb-studio-card sb-cr">
      <Head
        title={p.label || t("creativeReview.swap.title")}
        sub={t("creativeReview.swap.lead")}
        aside={
          <span className="sb-pill" data-tone={p.generic ? "warn" : "ok"}>
            <Icon name={p.generic ? "swap" : "check"} size={14} />
            {p.generic
              ? t("creativeReview.swap.generic", { rival: p.rival })
              : t("creativeReview.swap.specific", { brand: p.brand })}
          </span>
        }
      />
      <div className="sb-cr__swap">
        <section className="sb-cr__side">
          <span className="sb-cr__label">{t("creativeReview.swap.original")}</span>
          <Pieces pieces={p.original} />
        </section>
        <Icon name="arrowRight" size={16} className="sb-cr__swap-arrow" />
        <section className="sb-cr__side" data-rival>
          <span className="sb-cr__label">{t("creativeReview.swap.swapped", { rival: p.rival })}</span>
          <Pieces pieces={p.swapped} />
        </section>
      </div>
      {p.mentions === 0 && <p className="sb-studio-sub">{t("creativeReview.swap.noMention")}</p>}
      {p.why && <p className="sb-cr__why">{p.why}</p>}
      {p.asks ? (
        <div className="sb-cr__ask">
          <label className="sb-cr__ask-q" htmlFor={askId}>
            {p.question || t("creativeReview.swap.ask", { brand: p.brand })}
          </label>
          <Textarea
            id={askId}
            rows={2}
            maxLength={200}
            value={typed}
            placeholder={t("creativeReview.swap.placeholder")}
            onChange={(e) => values.set({ [p.name]: e.target.value })}
          />
        </div>
      ) : (
        <dl className="sb-cr__found">
          <div className="sb-cr__argument">
            <dt>{t("creativeReview.swap.differential")}</dt>
            <dd>{p.differential}</dd>
          </div>
        </dl>
      )}
      <div className="sb-studio-foot">
        <span />
        <Button size="sm" variant="primary" disabled={!differential || speak.busy || said} onClick={send}>
          {said ? t("blocks.said") : t("creativeReview.swap.send")}
        </Button>
      </div>
    </div>
  );
}

/** 61200 → "1:01.2". */
export function clockOf(ms: number) {
  const tenths = Math.floor(ms / 100);
  const s = Math.floor(tenths / 10);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}.${tenths % 10}`;
}

function Moment({ url, inMs, outMs, label }: { url: string; inMs: number; outMs: number; label: string }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const toggle = () => {
    const video = ref.current;
    if (!video) return;
    if (playing) return video.pause();
    if (video.currentTime < inMs / 1000 || video.currentTime >= outMs / 1000 - 0.05) video.currentTime = inMs / 1000;
    void video.play().catch(() => setFailed(true));
  };
  return (
    <button
      type="button"
      className="sb-cr__moment"
      data-playing={playing || undefined}
      aria-label={`${playing ? t("creativeReview.outtakes.pause") : t("creativeReview.outtakes.play")}: ${label}`}
      onClick={toggle}
      disabled={failed}
    >
      {/* biome-ignore lint/a11y/useMediaCaption: raw footage has no captions yet, the moment's words are beside it */}
      <video
        ref={ref}
        tabIndex={-1}
        playsInline
        preload="metadata"
        // The media fragment starts the picture at the moment and stops it at its end.
        src={`${url}#t=${inMs / 1000},${outMs / 1000}`}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => {
          if (e.currentTarget.currentTime >= outMs / 1000) e.currentTarget.pause();
        }}
        onError={() => setFailed(true)}
      />
      <span className="sb-cr__moment-play" aria-hidden="true">
        <Icon name={failed ? "alert" : playing ? "pause" : "play"} size={20} />
      </span>
      <span className="sb-cr__moment-time">
        {failed ? t("creativeReview.outtakes.failed") : `${clockOf(inMs)}–${clockOf(outMs)}`}
      </span>
    </button>
  );
}

export function OuttakesPart({
  part: p,
  values,
  speak,
}: {
  part: View<"outtakes">;
  values: StudioValues;
  speak: StudioSayContext;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const { ref, near } = useNearScreen<HTMLDivElement>();
  const sendKey = `${p.key}.send`;
  const said = speak.said.has(sendKey);
  const approved = p.items.filter((x) => x.decision === "approved");
  const send = () =>
    speak.say(
      sendKey,
      t("creativeReview.outtakes.say", {
        list: approved
          .map(
            (x) =>
              `• ${x.label} (${t(`creativeReview.outtakes.kind.${x.kind}`)}, ${clockOf(x.sourceInMs)}–${clockOf(x.sourceOutMs)}, ${x.artifactId}): "${x.heard}"`,
          )
          .join("\n"),
      }),
    );
  return (
    <div className="sb-studio-card sb-cr" ref={ref}>
      <Head
        title={p.label || t("creativeReview.outtakes.title")}
        sub={t("creativeReview.outtakes.lead")}
        aside={
          <span className="sb-pill" data-tone={p.pending ? undefined : "ok"}>
            {p.pending
              ? t("creativeReview.outtakes.pending", { count: p.pending })
              : t("creativeReview.outtakes.allReviewed")}
          </span>
        }
      />
      <ul className="sb-cr__moments">
        {p.items.map((item) => (
          <li key={item.id} className="sb-cr__take" data-decision={item.decision ?? undefined}>
            {near ? (
              <Moment
                url={api.artifacts.fileUrl(org.id, item.artifactId, { version: item.version })}
                inMs={item.sourceInMs}
                outMs={item.sourceOutMs}
                label={item.label}
              />
            ) : (
              <span className="sb-cr__moment" />
            )}
            <div className="sb-cr__take-body">
              <div className="sb-cr__take-title">
                <span className="sb-pill">{t(`creativeReview.outtakes.kind.${item.kind}`)}</span>
                <b>{item.label}</b>
              </div>
              <p className="sb-cr__heard">
                <span className="sb-cr__label">{t("creativeReview.outtakes.heard")}</span>
                <q>{item.heard}</q>
              </p>
              {item.why && <p className="sb-cr__why">{item.why}</p>}
              <div className="sb-cr__decide">
                {item.decision ? (
                  <>
                    <span className="sb-pill" data-tone={item.decision === "approved" ? "ok" : undefined}>
                      <Icon name={item.decision === "approved" ? "check" : "dash"} size={14} />
                      {item.decision === "approved"
                        ? t("creativeReview.outtakes.approved")
                        : t("creativeReview.outtakes.declined")}
                    </span>
                    <Button size="sm" variant="ghost" onClick={() => values.set({ [item.stateKey]: null })}>
                      {t("creativeReview.outtakes.undo")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button size="sm" variant="primary" onClick={() => values.set({ [item.stateKey]: "approved" })}>
                      {t("creativeReview.outtakes.approve")}
                    </Button>
                    <Button size="sm" onClick={() => values.set({ [item.stateKey]: "declined" })}>
                      {t("creativeReview.outtakes.decline")}
                    </Button>
                  </>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
      <div className="sb-studio-foot">
        <span className="sb-studio-sub">{approved.length ? "" : t("creativeReview.outtakes.noneApproved")}</span>
        <Button size="sm" variant="primary" disabled={!approved.length || speak.busy || said} onClick={send}>
          {said ? t("blocks.said") : t("creativeReview.outtakes.send")}
        </Button>
      </div>
    </div>
  );
}

/** A piece of the photo as a slide's background: the whole photo scaled so `frame` fills the box. */
export function frameBackground(url: string, frame: PanoramaRect): CSSProperties {
  const pos = (at: number, size: number) => (size >= 0.9999 ? 0 : (at / (1 - size)) * 100);
  return {
    backgroundImage: `url("${url}")`,
    backgroundSize: `${100 / frame.w}% ${100 / frame.h}%`,
    backgroundPosition: `${pos(frame.x, frame.w)}% ${pos(frame.y, frame.h)}%`,
  };
}

export function PanoramaPart({
  part: p,
  values,
  blockId,
  version,
}: {
  part: View<"panorama">;
  values: StudioValues;
  blockId: string;
  version: number;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const exporting = useExportPanorama(org.id, blockId, version);
  const [natural, setNatural] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const slideRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const dragRef = useRef<{
    start: number;
    x: number;
    y: number;
    offset: number;
    width: number;
    height: number;
    baseX: number;
    baseY: number;
    frame: number;
    pendingOffset: number | null;
  } | null>(null);
  const aspect = p.aspect ?? natural;
  const offset = p.offset;
  const geometry = aspect ? panoramaGeometry(aspect, p.slides, p.slideRatio, offset) : null;
  const url = api.artifacts.pictureUrl(org.id, p.artifactId, { version: p.version, size: "view" });
  const fileOf = (id: string) => api.artifacts.fileUrl(org.id, id);

  useEffect(
    () => () => {
      const frame = dragRef.current?.frame;
      if (frame) cancelAnimationFrame(frame);
    },
    [],
  );

  const applyDragVisual = (liveOffset: number) => {
    const d = dragRef.current;
    if (!d || !aspect) return;
    const nextGeo = panoramaGeometry(aspect, p.slides, p.slideRatio, liveOffset);
    const win = windowRef.current;
    if (win) {
      const dx = (nextGeo.window.x - d.baseX) * d.width;
      const dy = (nextGeo.window.y - d.baseY) * d.height;
      win.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      win.setAttribute("aria-valuenow", String(Math.round(liveOffset * 100)));
    }
    for (let i = 0; i < nextGeo.frames.length; i++) {
      const slide = slideRefs.current[i];
      const f = nextGeo.frames[i];
      if (!slide || !f) continue;
      const px = f.w >= 0.9999 ? 0 : (f.x / (1 - f.w)) * 100;
      const py = f.h >= 0.9999 ? 0 : (f.y / (1 - f.h)) * 100;
      slide.style.backgroundPosition = `${px}% ${py}%`;
    }
  };

  const resetDragVisual = () => {
    const win = windowRef.current;
    if (win) {
      win.style.transform = "";
      win.setAttribute("aria-valuenow", String(Math.round(p.offset * 100)));
    }
    if (!geometry) return;
    for (let i = 0; i < geometry.frames.length; i++) {
      const slide = slideRefs.current[i];
      const f = geometry.frames[i];
      if (!slide || !f) continue;
      const px = f.w >= 0.9999 ? 0 : (f.x / (1 - f.w)) * 100;
      const py = f.h >= 0.9999 ? 0 : (f.y / (1 - f.h)) * 100;
      slide.style.backgroundPosition = `${px}% ${py}%`;
    }
  };

  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || !geometry) return;
    const along = geometry.axis === "y";
    const pixels = along ? e.clientY - d.y : e.clientX - d.x;
    const nextOffset = draggedOffset(geometry, d.start, pixels, along ? d.height : d.width);
    d.offset = nextOffset;
    d.pendingOffset = nextOffset;
    if (!d.frame) {
      d.frame = requestAnimationFrame(() => {
        d.frame = 0;
        const liveOffset = d.pendingOffset;
        if (liveOffset === null) return;
        d.pendingOffset = null;
        applyDragVisual(liveOffset);
      });
    }
  };
  const drop = () => {
    const d = dragRef.current;
    if (!d) return;
    if (d.frame) cancelAnimationFrame(d.frame);
    const committed = Math.round(d.offset * 1000) / 1000;
    dragRef.current = null;
    if (windowRef.current) windowRef.current.style.transform = "";
    values.set({ [p.name]: committed, [p.filesKey]: [] });
    setDragging(false);
  };
  const cancelDrag = () => {
    const d = dragRef.current;
    if (!d) return;
    if (d.frame) cancelAnimationFrame(d.frame);
    dragRef.current = null;
    resetDragVisual();
    setDragging(false);
  };
  const nudge = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const by =
      e.key === "ArrowLeft" || e.key === "ArrowUp" ? -step : e.key === "ArrowRight" || e.key === "ArrowDown" ? step : 0;
    if (!by || !geometry?.axis) return;
    e.preventDefault();
    values.set({ [p.name]: Math.min(1, Math.max(0, Math.round((p.offset + by) * 1000) / 1000)), [p.filesKey]: [] });
  };
  const setSlides = (n: number) =>
    values.set({
      [p.slidesKey]: Math.min(CREATIVE_LIMITS.slidesMax, Math.max(CREATIVE_LIMITS.slidesMin, n)),
      [p.filesKey]: [],
    });

  return (
    <div className="sb-studio-card sb-cr">
      <Head
        title={p.label || t("creativeReview.panorama.title")}
        sub={p.why || t("creativeReview.panorama.lead")}
        aside={
          <fieldset className="sb-cr__stepper" aria-label={t("creativeReview.panorama.slides")}>
            <Button
              size="sm"
              variant="ghost"
              aria-label="−"
              disabled={p.slides <= CREATIVE_LIMITS.slidesMin}
              onClick={() => setSlides(p.slides - 1)}
            >
              <Icon name="dash" size={16} />
            </Button>
            <span>{t("live.kinds.slideCount", { count: p.slides })}</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="+"
              disabled={p.slides >= CREATIVE_LIMITS.slidesMax}
              onClick={() => setSlides(p.slides + 1)}
            >
              <Icon name="plus" size={16} />
            </Button>
          </fieldset>
        }
      />
      <div
        ref={stage}
        className="sb-cr__stage"
        style={{ aspectRatio: aspect ? String(aspect) : undefined }}
        data-dragging={dragging ? true : undefined}
      >
        <img
          src={url}
          alt=""
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth && img.naturalHeight) setNatural(img.naturalWidth / img.naturalHeight);
          }}
        />
        {geometry ? (
          <div
            ref={windowRef}
            className="sb-cr__window"
            role="slider"
            tabIndex={0}
            aria-label={t("creativeReview.panorama.drag")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(offset * 100)}
            data-axis={geometry.axis ?? undefined}
            style={{
              left: `${geometry.window.x * 100}%`,
              top: `${geometry.window.y * 100}%`,
              width: `${geometry.window.w * 100}%`,
              height: `${geometry.window.h * 100}%`,
            }}
            onPointerDown={(e) => {
              if (!geometry.axis || !stage.current) return;
              const rect = stage.current.getBoundingClientRect();
              e.currentTarget.setPointerCapture(e.pointerId);
              dragRef.current = {
                start: p.offset,
                x: e.clientX,
                y: e.clientY,
                offset: p.offset,
                width: rect.width,
                height: rect.height,
                baseX: geometry.window.x,
                baseY: geometry.window.y,
                frame: 0,
                pendingOffset: null,
              };
              setDragging(true);
            }}
            onPointerMove={move}
            onPointerUp={drop}
            onPointerCancel={cancelDrag}
            onKeyDown={nudge}
          >
            {geometry.frames.map((_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the slides in order
              <span key={i} className="sb-cr__cut">
                <span className="sb-cr__cut-n">{i + 1}</span>
              </span>
            ))}
          </div>
        ) : (
          <span className="sb-cr__loading">{t("creativeReview.panorama.loading")}</span>
        )}
      </div>
      <p className="sb-studio-sub">
        {geometry?.axis ? t("creativeReview.panorama.drag") : geometry ? t("creativeReview.panorama.whole") : ""}
      </p>
      {geometry && (
        <ol className="sb-cr__strip" aria-label={t("creativeReview.panorama.title")}>
          {geometry.frames.map((frame, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the slides in order
            <li key={i} style={{ aspectRatio: String(p.slideRatio) }}>
              <span
                ref={(el) => {
                  slideRefs.current[i] = el;
                }}
                className="sb-cr__slide"
                style={frameBackground(url, frame)}
              />
              <span className="sb-cr__slide-n">{i + 1}</span>
            </li>
          ))}
        </ol>
      )}
      {p.files.length > 0 && (
        <ol className="sb-cr__files">
          {p.files.map((id, i) => (
            <li key={id}>
              <a href={fileOf(id)} target="_blank" rel="noopener noreferrer">
                <Icon name="image" size={16} />
                {t("creativeReview.panorama.open", { n: i + 1 })}
              </a>
            </li>
          ))}
        </ol>
      )}
      <div className="sb-studio-foot">
        <span className="sb-studio-sub" role="status">
          {exporting.isError
            ? t("creativeReview.panorama.failed")
            : exporting.isPending
              ? t("creativeReview.panorama.exporting")
              : p.files.length
                ? t("creativeReview.panorama.exported", { count: p.files.length })
                : t("creativeReview.panorama.ratio", { ratio: p.ratio })}
        </span>
        <Button
          size="sm"
          variant={p.files.length ? "default" : "primary"}
          disabled={!geometry || exporting.isPending || dragging}
          onClick={() => exporting.mutate(p.name)}
        >
          <Icon name={exporting.isPending ? "spinner" : "download"} size={16} />
          {p.files.length
            ? t("creativeReview.panorama.again")
            : t("creativeReview.panorama.export", { count: p.slides })}
        </Button>
      </div>
    </div>
  );
}
