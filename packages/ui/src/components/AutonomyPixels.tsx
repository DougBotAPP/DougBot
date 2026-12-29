import { lazy, Suspense } from "react";
import { PIXEL_ART } from "../brand/doug";
import { cx } from "../cx";
import type { AgentColor, AgentEyes } from "./AgentLook";
import { AgentSticker } from "./AgentSticker";

export { drawAutonomy } from "./autonomy-pixel";

/**
 * How much a mission asks, drawn: the Doug's face says it (asking always, at ease, or straight at work).
 * Decorative: the row says it in words.
 */
export type AutonomyKind = "always" | "low_risk_auto" | "never";

/** How much a mission asks, as the Doug's face says it: asking always, at ease, or straight at work. */
const AUTONOMY_MOOD = { always: "wow", low_risk_auto: "deal", never: "thinking" } as const;

const LazyPixelAutonomy = PIXEL_ART
  ? lazy(() => import("./autonomy-pixel").then((m) => ({ default: m.PixelAutonomy })))
  : null;

export function AutonomyPixels(props: {
  kind: AutonomyKind;
  color?: AgentColor;
  eyes?: AgentEyes;
  alive?: boolean;
  size?: number;
  className?: string;
}) {
  if (LazyPixelAutonomy) {
    return (
      <Suspense fallback={null}>
        <LazyPixelAutonomy {...props} />
      </Suspense>
    );
  }
  const { kind, alive = false, size = 44, className } = props;
  return (
    <span
      className={cx("ac-autonomy", className)}
      data-kind={kind}
      data-alive={alive || undefined}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <AgentSticker mood={AUTONOMY_MOOD[kind]} size={size} />
    </span>
  );
}
