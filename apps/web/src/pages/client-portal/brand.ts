import { contrastOf, isHexColor } from "@dougbot/ui/agent/engine";
import type { CSSProperties } from "react";

/** Every custom solid carries its own text colour, including the preview and dark mode. */
export function portalColors({ primary, accent }: { primary?: string | null; accent?: string | null }): CSSProperties {
  const values: Record<string, string> = {};
  for (const [key, color] of [
    ["primary", primary],
    ["accent", accent],
  ] as const) {
    if (!color || !isHexColor(color)) continue;
    values[`--cp-${key}`] = color;
    values[`--cp-on-${key}`] = contrastOf(color, "#ffffff") >= 4.5 ? "#ffffff" : "#000000";
  }
  if (values["--cp-primary"]) {
    values["--vd-green"] = "var(--cp-primary)";
    values["--vd-on-green"] = "var(--cp-on-primary)";
  }
  return values;
}
