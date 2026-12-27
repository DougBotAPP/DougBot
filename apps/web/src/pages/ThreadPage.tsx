import { lazy, Suspense } from "react";
import { ChannelSkeleton } from "@/chat/ChannelSkeleton";
import type { ThreadPageProps } from "./ThreadPageView";

const LazyThreadPageView = lazy(() => import("./ThreadPageView").then((m) => ({ default: m.ThreadPageView })));

/**
 * A thread: its header, where it came from and its
 * context block on top, then its conversation with the channel's own rows,
 * live runs and composer (ChannelPage in thread mode). Archived: read only.
 * A mission's thread has the mission as its header (plan strip, what runs, sessions).
 * `onClose`: shown in the panel beside its channel, not as a page.
 */
export function ThreadPage(props: ThreadPageProps) {
  const panel = Boolean(props.onClose) || Boolean(props.bare);
  return (
    <Suspense fallback={<ChannelSkeleton thread panel={panel} />}>
      <LazyThreadPageView {...props} />
    </Suspense>
  );
}
