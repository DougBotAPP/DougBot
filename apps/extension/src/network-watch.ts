/*
 * The tab's own requests while an agent acts in it (docs/adr/doug-0079-person-browser.md), read from Chrome's debugger
 * (`Network.requestWillBeSent`, `loadingFinished`, `loadingFailed`): the settle after an action waits for a request the
 * action started, as the agent's own browser does with its wrapped `fetch` (`packages/engine/src/browser/surface.ts`).
 * Pictures, fonts, styles and media never hold a step; a request older than a second before the action (a long poll, a
 * stream) is left out, so a page that keeps one open isn't waited on at every step.
 */

/** The kinds of request whose answer the page draws: what a click's "Load prices" asks for. */
const COUNTED = new Set(["Document", "XHR", "Fetch"]);
/** Requests open longer than this (SSE streams, aborted fetches, memory-cached hits) never belong to a settle window. */
const MAX_AGE_MS = 60_000;
const PRUNE_THRESHOLD = 32;

export interface NetworkWatch {
  /** One debugger event of a tab; anything but the three network events is ignored. */
  event(tabId: number, method: string, params: unknown, now: number): void;
  /** Requests still open that started at `since` or later. */
  pending(tabId: number, since: number): number;
  forget(tabId: number): void;
}

export function createNetworkWatch(): NetworkWatch {
  const tabs = new Map<number, Map<string, number>>();
  const pruneFront = (open: Map<string, number>, now: number) => {
    const cutoff = now - MAX_AGE_MS;
    for (const [id, at] of open) {
      // Map preserves insertion order; stop at the first fresh entry under monotonic timestamps.
      if (at >= cutoff) break;
      open.delete(id);
    }
  };
  return {
    event(tabId, method, params, now) {
      const p = (params ?? {}) as { requestId?: unknown; type?: unknown };
      if (typeof p.requestId !== "string") return;
      if (method === "Network.requestWillBeSent") {
        if (typeof p.type === "string" && !COUNTED.has(p.type)) return;
        let open = tabs.get(tabId);
        if (!open) {
          open = new Map();
          tabs.set(tabId, open);
        } else if (open.size >= PRUNE_THRESHOLD) {
          pruneFront(open, now);
        }
        // A redirect sends the same id again: it stays one request, from its first start.
        if (!open.has(p.requestId)) open.set(p.requestId, now);
      } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
        const open = tabs.get(tabId);
        if (open) {
          open.delete(p.requestId);
          if (open.size === 0) tabs.delete(tabId);
        }
      }
    },
    pending(tabId, since) {
      const open = tabs.get(tabId);
      if (!open || open.size === 0) return 0;
      pruneFront(open, since);
      if (open.size === 0) {
        tabs.delete(tabId);
        return 0;
      }
      let n = 0;
      for (const at of open.values()) if (at >= since) n++;
      return n;
    },
    forget(tabId) {
      tabs.delete(tabId);
    },
  };
}

/** Actions that stay on the current document: no navigation to wait for, so no load wait and no second settle. */
export const SAME_PAGE = new Set(["fill", "hover", "scroll"]);
/** After a click or a key the page may answer later: it gets 400 ms for its first change. */
export const LATE = new Set(["click", "double_click", "press"]);
/** The whole settle after an action, DOM, placeholders and requests together. */
export const SETTLE_MAX_MS = 2000;

/** How the settle after one action goes. */
export function settlePlan(kind: string): { lateMs: number; load: boolean } {
  return { lateMs: LATE.has(kind) ? 400 : 0, load: !SAME_PAGE.has(kind) };
}
