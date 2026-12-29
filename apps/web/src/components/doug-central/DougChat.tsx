import { lazy, Suspense } from "react";
import type { DougChatProps } from "./DougChatBody";

const LazyDougChatBody = lazy(() => import("./DougChatBody").then((m) => ({ default: m.DougChatBody })));

/**
 * Lazy facade over `DougChatBody` so `Markdown`, `Composer` and realtime hooks stay off `/central` initial load until
 * a workspace chat is opened.
 */
export function DougChat(props: DougChatProps) {
  return (
    <Suspense fallback={null}>
      <LazyDougChatBody {...props} />
    </Suspense>
  );
}
