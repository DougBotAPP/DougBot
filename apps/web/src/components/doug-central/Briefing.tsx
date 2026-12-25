import { useDougCentralAudioUrl, useDougCentralBriefing } from "@dougbot/client";
import type { DougCentralBriefing, DougCentralChapter } from "@dougbot/client/lib/doug-central";
import { briefingSeconds, clockOf } from "@dougbot/client/lib/doug-central-view";
import { Button, Dialog, DialogBody, DougTileLogo, Icon, Skeleton } from "@dougbot/ui";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

/** The header's "Ouvir ronda": a waveform and how long the round runs (or how many chapters, before it's read). */
export function ListenButton({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  const briefing = useDougCentralBriefing(true);
  const seconds = briefingSeconds(briefing.data);
  const chapters = briefing.data?.chapters.length ?? 0;
  return (
    <button type="button" className="dgc-listen vd-pill" onClick={onOpen} aria-haspopup="dialog">
      <span className="dgc-listen__play" aria-hidden="true">
        <Icon name="play" size={14} />
      </span>
      <span className="dgc-listen__label">{t("dougCentral.listen.button")}</span>
      <span className="dgc-wave" aria-hidden="true">
        {WAVE.map((bar) => (
          <i key={bar.id} style={{ height: `${bar.h}%` }} />
        ))}
      </span>
      {briefing.data && (
        <span className="dgc-listen__len">
          {briefing.data.audioAvailable && seconds > 0
            ? clockOf(seconds)
            : t("dougCentral.listen.chapters", { count: chapters })}
        </span>
      )}
    </button>
  );
}

/** A fixed waveform drawing: the button's look, not a measure of any sound. */
const WAVE = [30, 55, 80, 45, 95, 60, 35, 70, 100, 50, 75, 40, 85, 55, 30, 60].map((h, i) => ({ id: `bar-${i}`, h }));

/**
 * The round (docs/adr/doug-0212-doug-central.md §7): one chapter per workspace, read aloud by the server's voice when it
 * has one, else shown as text. Chapters play one after the other; a press on one starts there, and its ↗ goes to that
 * Doug.
 */
export function BriefingDialog({ onClose, onGoTo }: { onClose: () => void; onGoTo: (orgId: string) => void }) {
  const { t } = useTranslation();
  const briefing = useDougCentralBriefing(true);
  const data = briefing.data;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("dougCentral.listen.title")}
      description={t("dougCentral.listen.subtitle")}
      closeLabel={t("common.close")}
      width={520}
      className="dgc-sheet dgc-briefing"
    >
      <DialogBody>
        {briefing.isPending ? (
          <div className="dgc-briefing__loading" aria-busy="true">
            <span className="ac-visually-hidden">{t("dougCentral.listen.loading")}</span>
            <Skeleton height={48} />
            <Skeleton height={72} />
            <Skeleton height={72} />
          </div>
        ) : briefing.isError || !data ? (
          <p className="dgc-notice" role="alert">
            <Icon name="alert" size={16} />
            <span>{t("dougCentral.listen.failed")}</span>
          </p>
        ) : data.chapters.length === 0 ? (
          <p className="dgc-hint">{t("dougCentral.listen.empty")}</p>
        ) : (
          <Chapters briefing={data} onGoTo={onGoTo} />
        )}
      </DialogBody>
    </Dialog>
  );
}

function Chapters({ briefing, onGoTo }: { briefing: DougCentralBriefing; onGoTo: (orgId: string) => void }) {
  const { t } = useTranslation();
  const playable = briefing.audioAvailable;
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const audio = useRef<HTMLAudioElement>(null);
  const chapter = briefing.chapters[index] ?? null;
  const src = useDougCentralAudioUrl(playable && chapter?.audio ? chapter.orgId : null);
  const total = briefing.chapters.length;

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (el.paused) {
      setPlaying(true);
      void el.play().catch(() => setPlaying(false));
    } else {
      el.pause();
      setPlaying(false);
    }
  };
  const start = (i: number) => {
    setIndex(i);
    setPlaying(playable);
  };
  // The round's progress: chapters done plus this one's share.
  const overall = total > 0 ? Math.min(1, (index + progress) / total) : 0;
  return (
    <div className="dgc-briefing__in">
      {playable ? (
        <div className="dgc-player vd-card">
          <Button
            variant="primary"
            iconOnly
            icon={playing ? "pause" : "play"}
            aria-label={playing ? t("dougCentral.listen.pause") : t("dougCentral.listen.play")}
            onClick={toggle}
            disabled={!src}
          />
          <div className="dgc-player__line">
            <span className="dgc-player__now">
              {chapter && <DougTileLogo color={chapter.color} size={20} />}
              <b>{chapter?.name}</b>
              <small>
                {index + 1}/{total}
              </small>
            </span>
            <div
              className="dgc-progress"
              role="progressbar"
              aria-label={t("dougCentral.listen.progress")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(overall * 100)}
            >
              <span style={{ width: `${overall * 100}%` }} />
            </div>
          </div>
          {src && (
            // A new chapter (a new `key`) starts where the last ended or where the person pressed, already playing if
            // the round was.
            // biome-ignore lint/a11y/useMediaCaption: the chapter's words are shown under the player as text.
            <audio
              key={src}
              ref={audio}
              src={src}
              preload="none"
              autoPlay={playing}
              onLoadStart={() => setProgress(0)}
              onTimeUpdate={(e) => {
                const el = e.currentTarget;
                if (el.duration > 0) setProgress(el.currentTime / el.duration);
              }}
              onEnded={() => {
                if (index + 1 < total) setIndex(index + 1);
                else {
                  setPlaying(false);
                  setProgress(1);
                }
              }}
              onError={() => {
                if (chapter) setFailed((f) => new Set([...f, chapter.orgId]));
                setPlaying(false);
              }}
            />
          )}
        </div>
      ) : (
        <p className="dgc-notice dgc-notice--quiet">
          <Icon name="info" size={16} />
          <span>{t("dougCentral.listen.readInstead")}</span>
        </p>
      )}
      <ol className="dgc-chapters">
        {briefing.chapters.map((c, i) => (
          <ChapterRow
            key={c.orgId}
            chapter={c}
            current={playable && i === index}
            failed={failed.has(c.orgId)}
            onPlay={playable ? () => start(i) : undefined}
            onGoTo={() => onGoTo(c.orgId)}
          />
        ))}
      </ol>
    </div>
  );
}

function ChapterRow({
  chapter,
  current,
  failed,
  onPlay,
  onGoTo,
}: {
  chapter: DougCentralChapter;
  current: boolean;
  failed: boolean;
  onPlay?: () => void;
  onGoTo: () => void;
}) {
  const { t } = useTranslation();
  const head = (
    <>
      <DougTileLogo color={chapter.color} size={22} />
      <span className="dgc-chapter__name">
        <b>{t("dougCentral.dougFallback")}</b>
        <small className="dgc-ws">{chapter.name}</small>
      </span>
    </>
  );
  return (
    <li className="dgc-chapter" aria-current={current || undefined}>
      <div className="dgc-chapter__head">
        {onPlay ? (
          <button type="button" className="dgc-chapter__play" onClick={onPlay}>
            {head}
            <Icon name="play" size={14} />
          </button>
        ) : (
          <span className="dgc-chapter__play">{head}</span>
        )}
        <button
          type="button"
          className="dgc-iconbtn"
          aria-label={t("dougCentral.listen.goTo")}
          title={t("dougCentral.listen.goTo")}
          onClick={onGoTo}
        >
          <Icon name="arrowUpRight" size={16} />
        </button>
      </div>
      {failed && <p className="dgc-hint">{t("dougCentral.listen.audioFailed")}</p>}
      <p className="dgc-chapter__text">
        {chapter.state === "unavailable" ? t("dougCentral.listen.unavailable") : chapter.text}
      </p>
    </li>
  );
}
