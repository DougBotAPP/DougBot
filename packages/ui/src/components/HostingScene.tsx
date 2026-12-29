import { type CSSProperties, lazy, Suspense, useMemo } from "react";
import { PIXEL_ART } from "../brand/doug";
import { cx } from "../cx";
import type { Hosting } from "../sky/team";
import { Avatar } from "./Avatar";
import { ComputerPortrait } from "./Computer";
import { DougMark } from "./Logo";

export type { Hosting };

const HOSTING_CAST = [
  { name: "a", look: { color: "amber", eyes: "round" } },
  { name: "b", look: { color: "sky", eyes: "round" } },
  { name: "c", look: { color: "green", eyes: "round" } },
] as const;

const LazyHostingPixelSky = PIXEL_ART
  ? lazy(() =>
      Promise.all([import("../hooks/useDawn"), import("../sky/team"), import("./PixelSky")]).then(
        ([{ useDawn }, { teamSky }, { PixelSky }]) => ({
          default: function HostingPixelSky({ cloud, fixed }: { cloud: boolean; fixed?: boolean }) {
            const day = useDawn(cloud, { dusk: true });
            const options = useMemo(() => teamSky(fixed ? 1 : day), [fixed, day]);
            return <PixelSky options={options} />;
          },
        }),
      ),
    )
  : null;

/**
 * The choice of where a workspace lives, drawn: on the Cloud, day, the always-on server lit and the team up under it;
 * on one's own server, night, the laptop dark and the team asleep (they stop when it does). Turns from one to the other
 * with the dawn's motion (held still with reduced motion). `tall`: a window's side, the server over the team. `band`:
 * a strip over a sheet, side by side. Decorative: the words beside it say the same.
 */
export function HostingScene({ hosting, shape = "band" }: { hosting: Hosting; shape?: "band" | "tall" }) {
  const cloud = hosting === "cloud";
  return (
    <div className={cx("ac-hosting", `ac-hosting--${shape}`)} data-hosting={hosting} aria-hidden="true">
      {LazyHostingPixelSky && (
        <Suspense fallback={null}>
          <LazyHostingPixelSky cloud={cloud} />
        </Suspense>
      )}
      <div className="ac-hosting__row">
        <span className="ac-hosting__cast" data-awake={cloud ? "" : undefined}>
          {HOSTING_CAST.map((a, i) => (
            <span key={a.name} className="ac-hosting__agent" style={{ "--i": i } as CSSProperties}>
              <Avatar
                kind="agent"
                name={a.name}
                appearance={a.look}
                size="lg"
                framed={false}
                state={cloud ? "idle" : "sleeping"}
                expression={cloud ? "happy" : undefined}
              />
            </span>
          ))}
        </span>
        <span className="ac-hosting__trail" data-lit={cloud ? "" : undefined}>
          {[0, 1, 2, 3, 4].map((n) => (
            <i key={n} />
          ))}
        </span>
        <ComputerPortrait kind={cloud ? "linux" : "mac"} state={cloud ? "online" : "offline"} size={96} />
      </div>
    </div>
  );
}

/** Where the desktop app's first screen says a workspace can live: the Cloud, this computer, or one always on. */
export type Place = "cloud" | "here" | "box";

/** A pixel cloud under the Cloud's agent: its body, and its underside every other pixel (`=`). */
const CLOUD = [
  "........########..........",
  ".....##############.......",
  "...##################.....",
  "..#####################...",
  ".#########################",
  "##########################",
  "##########################",
  "=.=.=.=.=.=.=.=.=.=.=.=.=.",
  ".=.=.=.=.=.=.=.=.=.=.=.=..",
];

function PixelCloud() {
  return (
    <svg
      className="ac-place__cloud"
      viewBox={`0 0 ${CLOUD[0]?.length ?? 0} ${CLOUD.length}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      {CLOUD.flatMap((row, y) =>
        [...row].map((c, x) =>
          c === "." ? null : (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing, cells by their place
            <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} className={c === "#" ? "body" : "under"} />
          ),
        ),
      )}
    </svg>
  );
}

/** A smooth vector cloud under the Cloud's agent when `PIXEL_ART` is off. */
function VectorCloud() {
  return (
    <svg className="ac-place__cloud" viewBox="0 0 130 45" aria-hidden="true">
      <path className="under" d="M22 39h86a9 9 0 0 0 0-18H22a9 9 0 0 0 0 18Z" />
      <path
        className="body"
        d="M25 35h80a10 10 0 0 0 1-19.95A15 15 0 0 0 79.5 7.5a18 18 0 0 0-33 4.5A12 12 0 0 0 25 35Z"
      />
    </svg>
  );
}

/**
 * The desktop app's "Onde seu workspace vai ficar?" drawn (ADR 0066 §1, amended 2026-11-14): the team under the place
 * picked, day in every one: Doug on a cloud, this computer as its portrait (`computer`),
 * one always on as the server tower. Decorative: the words beside it say the same.
 */
export function PlaceScene({
  place,
  computer = "mac",
  shape = "tall",
}: {
  place: Place;
  computer?: "mac" | "windows" | "linux";
  shape?: "band" | "tall";
}) {
  return (
    <div className={cx("ac-hosting", `ac-hosting--${shape}`, "ac-place")} data-place={place} aria-hidden="true">
      {LazyHostingPixelSky && (
        <Suspense fallback={null}>
          <LazyHostingPixelSky cloud fixed />
        </Suspense>
      )}
      <div className="ac-hosting__row">
        <span className="ac-hosting__cast" data-awake="">
          {HOSTING_CAST.map((a, i) => (
            <span key={a.name} className="ac-hosting__agent" style={{ "--i": i } as CSSProperties}>
              <Avatar
                kind="agent"
                name={a.name}
                appearance={a.look}
                size="lg"
                framed={false}
                state="idle"
                expression={i === 1 ? "happy" : undefined}
              />
            </span>
          ))}
        </span>
        <span className="ac-hosting__trail ac-place__trail" data-lit="">
          {[0, 1, 2].map((n) => (
            <i key={n} />
          ))}
        </span>
        <span className="ac-place__subject" key={place}>
          {place === "cloud" ? (
            <span className="ac-place__brand">
              <DougMark size={76} />
              {PIXEL_ART ? <PixelCloud /> : <VectorCloud />}
            </span>
          ) : (
            <ComputerPortrait kind={place === "here" ? computer : "linux"} state="online" size={96} />
          )}
        </span>
      </div>
    </div>
  );
}
