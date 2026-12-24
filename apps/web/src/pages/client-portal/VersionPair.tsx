import { postAspect } from "@dougbot/client/lib/instagram-post";
import { Button } from "@dougbot/ui";
import { type RefObject, useState } from "react";
import type { PortalFiles, PostMark, PostVersion } from "./types";
import type { Words } from "./words";

interface PairProps {
  before: PostVersion;
  after: PostVersion;
  page: number;
  onPage: (page: number) => void;
  mark?: PostMark;
  tall: boolean;
  files: PortalFiles;
  w: Words;
  video: RefObject<HTMLVideoElement | null>;
}

export function VersionPair(props: PairProps) {
  const { before, after, page, onPage, w } = props;
  const count = Math.max(before.media.length, after.media.length);
  return (
    <div className="cp-pair">
      <div className="cp-pair__pieces">
        <Piece {...props} version={before} />
        <Piece {...props} version={after} />
      </div>
      {count > 1 && (
        <div className="cp-pair__nav">
          <Button
            size="sm"
            icon="chevronLeft"
            iconOnly
            aria-label={w.prevSlide}
            disabled={page <= 1}
            onClick={() => onPage(page - 1)}
          />
          <span aria-live="polite">
            {w.slide(page)} / {count}
          </span>
          <Button
            size="sm"
            icon="chevronRight"
            iconOnly
            aria-label={w.nextSlide}
            disabled={page >= count}
            onClick={() => onPage(page + 1)}
          />
        </div>
      )}
    </div>
  );
}

function Piece({ version, after, page, mark, tall, files, w, video }: PairProps & { version: PostVersion }) {
  const current = version.version === after.version;
  const first = version.media[0];
  const item = version.media[page - 1];
  const [aspect, setAspect] = useState(tall ? 9 / 16 : 0.8);
  const measure = (img: HTMLImageElement) => {
    if (!tall) setAspect(postAspect(img.naturalWidth, img.naturalHeight));
  };
  const point = mark?.page === page && mark.x !== null && mark.y !== null ? { x: mark.x * 100, y: mark.y * 100 } : null;
  const label = `V${version.version} · ${current ? w.current : w.previous}`;
  return (
    <figure className="cp-pair__piece">
      <figcaption className="ac-captop">{label}</figcaption>
      {/* Pins use the first slide's frame, even when a later slide is letterboxed inside it. */}
      {page !== 1 && !tall && first?.kind === "image" && (
        <img hidden src={files.media(first.id)} alt="" onLoad={(e) => measure(e.currentTarget)} />
      )}
      <div className="cp-pair__frame" style={{ aspectRatio: String(aspect) }}>
        {!item ? (
          <span>{w.missingSlide}</span>
        ) : item.kind === "video" ? (
          // biome-ignore lint/a11y/useMediaCaption: the client's video under review
          <video
            ref={current ? video : undefined}
            aria-label={label}
            src={files.media(item.id)}
            controls
            playsInline
            preload="metadata"
            key={mark?.id ?? item.id}
            onLoadedMetadata={(e) => {
              if (mark?.atSeconds != null)
                e.currentTarget.currentTime = Math.min(e.currentTarget.duration, mark.atSeconds);
            }}
          />
        ) : item.kind === "image" ? (
          <img
            src={files.media(item.id)}
            alt={item.name}
            onLoad={(e) => {
              if (page === 1) measure(e.currentTarget);
            }}
          />
        ) : (
          <a className="cp-link" href={files.media(item.id)} target="_blank" rel="noreferrer">
            {item.name}
          </a>
        )}
      </div>
      {item?.kind === "image" && point && (
        <div className="cp-pair__detail">
          <img
            src={files.media(item.id)}
            alt={w.zoom}
            style={{
              aspectRatio: String(aspect),
              left: `${point.x}%`,
              top: `${point.y}%`,
              transform: `translate(-${point.x}%, -${point.y}%)`,
            }}
          />
        </div>
      )}
    </figure>
  );
}
