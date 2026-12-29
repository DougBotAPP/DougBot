/**
 * Whether a conversation's first message is loaded and when older pages may be asked for, kept pure so it can be tested
 * (docs/adr/doug-0154-mobile-chat-fast-scroll.md). The copy of a conversation brought back from the disk holds only its
 * newest messages (`SNAPSHOT_MESSAGES`, fewer than a page): taken for a short page, it marked the conversation's start
 * for good, and nothing older ever loaded. Only a page the server answered says so.
 */

export interface LatestPage {
  /** Messages in the conversation's latest page as the cache holds it. */
  length: number;
  /** That page was read from the server by this app (`messagesServed`), not brought back from the disk. */
  served: boolean;
  /** A page's worth (`PREFETCH_MESSAGES_PAGE` or `MESSAGES_PAGE`). */
  page: number;
  /** True when the server's latest page filled `page` (or older pages are already loaded), even if deletions shrank `length`. */
  hasMore?: boolean;
}

/** What asking for older messages does now: nothing yet (`wait`), nothing ever (`start`), or ask (`fetch`). */
export function olderStep(latest: LatestPage, oldestAtFloor: boolean): "wait" | "start" | "fetch" {
  if (oldestAtFloor) return "start";
  if (latest.hasMore) return "fetch";
  if (latest.length === 0 || latest.length < latest.page) return latest.served ? "start" : "wait";
  return "fetch";
}

/** The conversation's first message is loaded: what sits above it may show. */
export function atConversationStart(latest: LatestPage, olderDone: boolean): boolean {
  return olderDone || (latest.served && !latest.hasMore && latest.length < latest.page);
}
