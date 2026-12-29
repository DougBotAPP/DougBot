import type { ArtifactFileContent } from "@dougbot/client";
import { useArtifactBlob } from "@dougbot/client";
import {
  fileIcon,
  formatBytes,
  isJsonFile,
  isOfficePreview,
  MAX_PREVIEW_BYTES,
  MAX_UPLOAD_BYTES,
  previewKind,
  previewType,
} from "@dougbot/client/lib/files";
import { usePreviewGivesWay, VIEW_WAIT_MS } from "@dougbot/client/lib/preview-wait";
import {
  AudioPlayer,
  type AudioPlayerLabels,
  Icon,
  Spinner,
  Tip,
  VideoPlayer,
  type VideoPlayerLabels,
} from "@dougbot/ui";
import { lazy, type MouseEventHandler, type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { CodeBlock } from "@/components/CodeBlock";
import { useOrg } from "@/components/org-context";
import { ImageZoom } from "./ImageZoom";
import { objectUrls } from "./object-urls";
import { useSoundPeaks } from "./sound-peaks";

export { objectUrls };

// The Office viewers draw on the spreadsheet and slides engines: they load when an Office file opens, not with the app.
const OfficePreview = lazy(() =>
  import("@/components/live/office/OfficePreview").then((m) => ({ default: m.OfficePreview })),
);

// Loaded on demand when an Office file opens.

/** "relatorio.pdf · 1,2 MB" with the type's icon. */
export function FileSummary({ content }: { content: ArtifactFileContent }) {
  const { i18n } = useTranslation();
  return (
    <span className="file-summary">
      <span className="file-summary__icon">
        <Icon name={fileIcon(content.name, content.contentType)} />
      </span>
      <span className="file-summary__text">
        <span className="file-summary__name" title={content.name}>
          {content.name}
        </span>
        <span className="small muted tabular">{formatBytes(i18n.language, content.size)}</span>
      </span>
    </span>
  );
}

/** The video player's words in the active language. */
export function useVideoLabels(): VideoPlayerLabels {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      play: t("files.video.play"),
      pause: t("files.video.pause"),
      replay: t("files.video.replay"),
      seek: t("files.video.seek"),
      volume: t("files.video.volume"),
      mute: t("files.video.mute"),
      unmute: t("files.video.unmute"),
      speed: (speed: number) => t("files.video.speed", { speed }),
      fullscreen: t("files.video.fullscreen"),
      exitFullscreen: t("files.video.exitFullscreen"),
      open: t("files.video.open"),
    }),
    [t],
  );
}

/** The sound player's words: the video player's, on its own timeline. */
export function useAudioLabels(): AudioPlayerLabels {
  const { t } = useTranslation();
  const video = useVideoLabels();
  return useMemo(() => ({ ...video, seek: t("voice.seek") }), [t, video]);
}

/** Images up to this size get a cover in the chat card: the server's light copy, so any upload (≤ 50 MB). */
export const MAX_THUMB_BYTES = MAX_UPLOAD_BYTES;

/** The blob of a previewable file as an object URL of exactly the allowed type (null until loaded). */
export function usePreviewUrl(artifactId: string, version: number, contentType: string, enabled: boolean) {
  const { org } = useOrg();
  const blob = useArtifactBlob(org.id, artifactId, version, enabled);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob.data) return;
    // Exactly the allowed type, whatever the server or the bytes say.
    const typed = new Blob([blob.data], { type: previewType(contentType) });
    const next = objectUrls.create(typed);
    setUrl(next);
    return () => {
      if (next) objectUrls.revoke(next);
    };
  }, [blob.data, contentType]);
  return { url, failed: blob.isError };
}

/**
 * A video on a chat message: our player in the tile's one box, played right there in parts (it starts at once,
 * whatever its size); its corner group opens the viewer, then the caller's actions; `tip`, its name and size, on hover
 * or the keys' focus, as a picture's. One this browser can't play (a codec it lacks) shows `fallback` instead, the
 * file's tile.
 */
export function FileVideo({
  content,
  artifactId,
  version,
  onOpen,
  actions,
  fallback,
  tip,
}: {
  content: ArtifactFileContent;
  artifactId: string;
  version: number;
  onOpen: () => void;
  actions?: ReactNode;
  fallback: ReactNode;
  tip?: string;
}) {
  const { org } = useOrg();
  const api = useApi();
  const [failed, setFailed] = useState(false);
  const labels = useVideoLabels();
  if (failed) return <>{fallback}</>;
  return (
    <div className="artifact-tile" data-kind="video">
      <Tip className="artifact-tile__tip" tip={tip} look="ac-msg__tip">
        <VideoPlayer
          src={api.artifacts.fileUrl(org.id, artifactId, { version })}
          name={content.name}
          labels={labels}
          onOpen={onOpen}
          actions={actions}
          onFailed={() => setFailed(true)}
        />
      </Tip>
    </div>
  );
}

/** A sound file in our player, drawn as its own wave (`useSoundPeaks`). */
function Sound({
  content,
  artifactId,
  version,
  variant,
  onFailed,
  children,
}: {
  content: ArtifactFileContent;
  artifactId: string;
  version: number;
  variant: "tile" | "viewer";
  onFailed: () => void;
  children?: ReactNode;
}) {
  const { org } = useOrg();
  const api = useApi();
  const labels = useAudioLabels();
  const box = useRef<HTMLDivElement>(null);
  const src = api.artifacts.fileUrl(org.id, artifactId, { version });
  const peaks = useSoundPeaks(src, content.size, box);
  return (
    <div ref={box} className={variant === "tile" ? "artifact-tile__player" : undefined}>
      <AudioPlayer
        key={src}
        src={src}
        name={content.name}
        variant={variant}
        peaks={peaks}
        labels={labels}
        onFailed={onFailed}
      >
        {children}
      </AudioPlayer>
    </div>
  );
}

/**
 * A sound on a chat message, played right there: `name` over its wave, `children` around the player (what opens the
 * viewer, the actions). One this browser can't play shows `fallback`, the file's tile.
 */
export function FileAudio({
  content,
  artifactId,
  version,
  name,
  fallback,
  children,
  onContextMenu,
}: {
  content: ArtifactFileContent;
  artifactId: string;
  version: number;
  name: ReactNode;
  fallback: ReactNode;
  children: ReactNode;
  onContextMenu?: MouseEventHandler;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return <>{fallback}</>;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: right click only; the open button inside is the accessible way
    <div className="artifact-tile" data-kind="audio" onContextMenu={onContextMenu}>
      {children}
      <Sound
        content={content}
        artifactId={artifactId}
        version={version}
        variant="tile"
        onFailed={() => setFailed(true)}
      >
        {name}
      </Sound>
    </div>
  );
}

/**
 * An uploaded file in the viewer (its name, size and Baixar are in the viewer's header): an inline preview only for
 * raster images and PDF (a blob of exactly that type, never the file's own origin), videos and sounds in our players (a
 * media element never runs the file as a page), and the text of small text files, read-only (JSON formatted, as a code
 * block reads it).
 */
export function FileView({
  content,
  artifactId,
  version,
  title,
  onSwipe,
  onPull,
}: {
  content: ArtifactFileContent;
  artifactId: string;
  version: number;
  title: string;
  /** A picture: a finger's sideways swipe (or a trackpad's flick) moves to the next or previous one. */
  onSwipe?: ((dir: 1 | -1) => void) | undefined;
  /** A picture: pulled down while fitted, it closes the viewer. */
  onPull?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  // An Office file is drawn from the server's reading of it (ADR 0198), never from its bytes here.
  const read = previewKind(content.contentType, content.name);
  const kind = isOfficePreview(read) ? null : read;
  // A video or a sound streams from the download: any size plays. The rest load whole, up to the preview limit.
  // A picture shows the server's light copy (2048 px at most, Baixar has the original): any upload, and it opens at once.
  const canPreview = kind !== null && (kind === "video" || kind === "image" || content.size <= MAX_PREVIEW_BYTES);
  const preview = usePreviewUrl(artifactId, version, content.contentType, kind === "pdf" && canPreview);
  const url = preview.url;
  // A PDF whose bytes keep not coming says so, as one that failed does: the viewer's Download stays above it.
  const failed = usePreviewGivesWay(kind === "pdf" && canPreview && !url, preview.failed, VIEW_WAIT_MS);
  const [videoFailed, setVideoFailed] = useState(false);
  const videoLabels = useVideoLabels();
  const [audioFailed, setAudioFailed] = useState(false);

  // A spreadsheet, a presentation or a Word document the server reads for the apps to draw (ADR 0198).
  if (isOfficePreview(read) && content.size <= MAX_PREVIEW_BYTES) {
    return (
      <Suspense fallback={null}>
        <OfficePreview artifactId={artifactId} version={version} content={content} title={title} kind={read} />
      </Suspense>
    );
  }

  // A video fills the viewer, with its controls.
  if (kind === "video") {
    return (
      <div className="file-view file-view--image">
        {videoFailed ? (
          <p className="small muted">{t("files.previewFailed")}</p>
        ) : (
          <VideoPlayer
            key={`${artifactId}:${version}`}
            variant="viewer"
            src={api.artifacts.fileUrl(org.id, artifactId, { version })}
            name={content.name}
            labels={videoLabels}
            onFailed={() => setVideoFailed(true)}
          />
        )}
      </div>
    );
  }

  // A sound: our player alone in the viewer. One this browser can't play is a file to download.
  if (kind === "audio") {
    return (
      <div className="file-view file-view--audio">
        {audioFailed ? (
          <p className="small muted">{t("files.downloadOnly")}</p>
        ) : (
          <Sound
            content={content}
            artifactId={artifactId}
            version={version}
            variant="viewer"
            onFailed={() => setAudioFailed(true)}
          />
        )}
      </div>
    );
  }

  // A picture fills the viewer, with its zoom: its stage at once, the picture as soon as its bytes are here.
  if (kind === "image") {
    const picture = api.artifacts.pictureUrl(org.id, artifactId, { version, size: "view" });
    return (
      <div className="file-view file-view--image">
        <ImageZoom key={picture} src={picture} alt={t("files.imageAlt", { title })} onSwipe={onSwipe} onPull={onPull} />
      </div>
    );
  }
  return (
    <div className="file-view">
      {canPreview && (
        <div className={kind === "pdf" ? "file-view__preview file-view__preview--pdf" : "file-view__preview"}>
          {failed ? (
            <p className="small muted">{t("files.previewFailed")}</p>
          ) : !url ? (
            <span className="row small muted" style={{ gap: 8 }} role="status">
              <Spinner />
              {t("files.previewLoading")}
            </span>
          ) : (
            <iframe className="file-view__pdf" src={url} title={t("files.pdfFrame", { title })} />
          )}
        </div>
      )}
      {kind !== null && !canPreview && <p className="small muted">{t("files.tooBigToPreview")}</p>}
      {kind === null &&
        content.text !== undefined &&
        (isJsonFile(content.name, content.contentType) ? (
          <CodeBlock lang="json" text={content.text} />
        ) : (
          <pre className="file-view__text">
            <code>{content.text}</code>
          </pre>
        ))}
      {kind === null && content.text === undefined && <p className="small muted">{t("files.downloadOnly")}</p>}
    </div>
  );
}
