import { useRouterState } from "@tanstack/react-router";
import { ChannelSkeleton } from "@/chat/ChannelSkeleton";
import { LoadingPage } from "@/components/LoadingPage";

/** What a workspace address is, for the skeleton that stands in for it while its page loads. */
export type PendingShape = "channel" | "dm-agent" | "dm-person" | "thread" | "page" | "none";

/** The skeleton an address gets: a conversation's for a channel, a DM or a thread, a page's for the rest. */
export function pendingShape(pathname: string): PendingShape {
  const inOrg = /^\/org\/[^/]+(\/.*)?$/.exec(pathname);
  if (!inOrg) return "none";
  const rest = inOrg[1] ?? "";
  if (/^\/c\/[^/]+\/?$/.test(rest)) return "channel";
  if (/^\/dm\/agent\/[^/]+\/?$/.test(rest)) return "dm-agent";
  if (/^\/dm\/person\/[^/]+\/?$/.test(rest)) return "dm-person";
  if (/^\/threads\/[^/]+\/?$/.test(rest)) return "thread";
  return "page";
}

/**
 * The router's pending page (`defaultPendingComponent`, main.tsx): a page whose code or data is still on its way after
 * `defaultPendingMs` renders the lightweight skeleton of what is coming directly (no lazy chunk wait or blank fallback)
 * with `delayMs={0}` because `defaultPendingMs` already supplied the delay. Outside a workspace it draws nothing: the
 * first load's boot screen is still over the app there.
 */
export function PagePending() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const shape = pendingShape(pathname);
  switch (shape) {
    case "channel":
      return <ChannelSkeleton delayMs={0} />;
    case "dm-agent":
      return <ChannelSkeleton dm="agent" delayMs={0} />;
    case "dm-person":
      return <ChannelSkeleton dm="person" delayMs={0} />;
    case "thread":
      return <ChannelSkeleton thread delayMs={0} />;
    case "page":
      return (
        <main className="shell__main">
          <div className="page page--mid">
            <LoadingPage delayMs={0} />
          </div>
        </main>
      );
    default:
      return null;
  }
}
