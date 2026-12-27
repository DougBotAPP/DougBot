import type { HTMLAttributes } from "react";
import { cx } from "../cx";

/** A keyboard hint: "⌘", "↵", "esc". Decorative next to a label that already says the action. */
export function Kbd({ className, ...rest }: HTMLAttributes<HTMLElement>) {
  return <kbd className={cx("ac-kbd", className)} {...rest} />;
}

const APPLE_RE = /Mac|iPhone|iPad/;
let cachedAgent: string | null = null;
let cachedApple = false;

/** Apple platforms (macOS, iOS, iPadOS): ⌘ is the shortcut key there, as noVNC also assumes. */
export const isApple = () => {
  if (typeof navigator === "undefined") return false;
  const agent = navigator.platform || navigator.userAgent || "";
  if (agent !== cachedAgent) {
    cachedAgent = agent;
    cachedApple = APPLE_RE.test(agent);
  }
  return cachedApple;
};

/** "⌘" on Apple platforms, "Ctrl" elsewhere. */
export const modKey = () => (isApple() ? "⌘" : "Ctrl");

/** A shortcut in a sentence, as the platform writes it: "⌘C" on Apple platforms, "Ctrl+C" elsewhere. */
export const shortcut = (key: string) => (isApple() ? `⌘${key}` : `Ctrl+${key}`);
