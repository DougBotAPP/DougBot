import { useApi } from "@dougbot/client";
import {
  fitsVideo,
  type OpeningPreview,
  type OpeningProps,
  sourceKey,
  useOpeningPreview,
} from "@dougbot/client/lib/opening-preview";
import { Button, Icon, onSight, sight } from "@dougbot/ui";
import type { OpeningCut } from "@dougbot/ui/blocks/spec";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useNearScreen } from "./near-screen";
import "./opening-studio.css";

const outOfSight = () => {
  const s = sight();
  return s === "away" || s === "hidden";
};

function Clip({ url, clip, preview }: { url: string; clip: OpeningCut; preview?: OpeningPreview }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(-1);
  const { take = -1, playing, fail, next, tick } = preview ?? {};
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const seek = () => {
      if (!fitsVideo(clip, video.duration)) return fail?.();
      video.currentTime = clip.sourceInMs / 1000;
      setReady(take);
    };
    if (video.error) return fail?.();
    if (video.readyState >= 1) seek();
    else video.addEventListener("loadedmetadata", seek);
    return () => video.removeEventListener("loadedmetadata", seek);
  }, [clip, take, fail]);

  useEffect(() => {
    const video = ref.current;
    if (!video || !playing || ready !== take || outOfSight()) return;
    let active = true;
    let frame = 0;
    const update = () => {
      if (!active || outOfSight()) {
        frame = 0;
        return;
      }
      if (!video.seeking) tick?.(video.currentTime);
      frame = requestAnimationFrame(update);
    };
    void video
      .play()
      .then(() => {
        if (active && !outOfSight()) update();
      })
      .catch(() => {
        if (active) fail?.();
      });
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      video.pause();
    };
  }, [playing, ready, take, tick, fail]);

  return (
    <video
      tabIndex={-1}
      ref={ref}
      muted
      playsInline
      preload="metadata"
      src={url}
      style={{ opacity: preview && ready === take ? 1 : 0, transform: `scale(${clip.zoom})` }}
      onTimeUpdate={(event) => {
        if (playing && ready === take && !event.currentTarget.seeking) tick?.(event.currentTarget.currentTime);
      }}
      onEnded={next}
      onError={fail}
    />
  );
}

/** Opening studio body split out of `SpecBlock` and paused on ADR 0228 sight loss (`away` | `hidden`). */
export function OpeningStudioBody(props: OpeningProps) {
  const api = useApi();
  const { org } = useOrg();
  const { t, i18n } = useTranslation();
  const preview = useOpeningPreview(props, i18n.language);
  const { ref, near } = useNearScreen<HTMLDivElement>();
  const pause = preview?.pause;
  useEffect(() => {
    if (!near || outOfSight()) pause?.();
    const hide = () => {
      if (document.hidden) pause?.();
    };
    const offSight = onSight((state) => {
      if (state === "away" || state === "hidden") pause?.();
    });
    document.addEventListener("visibilitychange", hide);
    return () => {
      offSight();
      document.removeEventListener("visibilitychange", hide);
    };
  }, [near, pause]);
  if (!preview) return null;
  const { cut, clips, segments, shot, playing, ended, failed, words, chosen, total } = preview;
  const playLabel = failed
    ? words.retry
    : playing
      ? t("files.video.pause")
      : ended
        ? t("files.video.replay")
        : t("files.video.play");
  return (
    <div className="sb-opening" ref={ref}>
      <div className="sb-opening__main">
        <button
          type="button"
          className="sb-opening__screen"
          data-playing={playing || undefined}
          data-failed={failed || undefined}
          aria-label={`${playLabel}: ${preview.item.text}`}
          onClick={preview.toggle}
        >
          {near &&
            !failed &&
            clips.map((clip) => (
              <Clip
                key={sourceKey(clip)}
                url={api.artifacts.fileUrl(org.id, clip.artifactId, { version: clip.version })}
                clip={clip}
                preview={clip === cut ? preview : undefined}
              />
            ))}
          <span className="sb-opening__caption">{failed ? words.error : cut.caption}</span>
          <span className="sb-opening__play" aria-hidden="true">
            <Icon name={failed || ended ? "replay" : "play"} size={20} />
          </span>
          <span className="sb-opening__time">
            <Icon name={playing ? "pause" : "play"} size={14} />
            {total}
          </span>
        </button>
        <div className="sb-opening__angles">
          <b className="sb-opening__title">{words.title}</b>
          {props.part.items.map((item, index) => (
            <button
              type="button"
              key={item.letter}
              className="spec-block__hook-opt"
              data-on={index === preview.index || undefined}
              aria-pressed={index === preview.index}
              onClick={() => preview.choose(index, !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)}
            >
              <span className="spec-block__hook-angle">
                {item.letter} · {item.angle}
                {item.recommended ? ` · ${props.part.words.recommended}` : ""}
                {item.voters.length > 0 && ` · ${props.part.words.voteCount(item.voters.length)}`}
              </span>
              <b>{item.text}</b>
            </button>
          ))}
        </div>
      </div>
      <div className="sb-opening__info">
        <span>{words.preview}</span>
        <b>{cut.label}</b>
      </div>
      <div className="sb-opening__track">
        {segments.map((segment, index) => (
          <button
            type="button"
            key={segment.end}
            aria-current={index === shot ? "step" : undefined}
            aria-label={segment.description}
            onClick={() => preview.seek(index)}
            style={{ flexGrow: segment.duration }}
          >
            <span>{segment.label}</span>
            <small>{segment.time}</small>
            <i aria-hidden="true" style={{ transform: `scaleX(${segment.progress})` }} />
          </button>
        ))}
      </div>
      <div className="sb-opening__controls">
        <Button size="sm" icon={playing ? "pause" : "play"} onClick={preview.toggle}>
          {playLabel}
        </Button>
        <Button
          size="sm"
          icon={chosen ? "check" : undefined}
          variant={chosen ? "default" : "primary"}
          disabled={props.busy || chosen || failed}
          onClick={preview.use}
        >
          {chosen ? t("blocks.said") : words.use}
        </Button>
      </div>
    </div>
  );
}
