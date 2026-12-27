import { cleanAnnotations, cleanViewport, pageRefOf, plainPage, tabInfo } from "@dougbot/client/lib/page-ref";
import { setPendingAnnotatedPage } from "./annotations";
import type { ExtensionAnnotating, ExtensionPage, TabLinkState } from "./extension";
import { extensionOrigin } from "./extension-env";

const TAG = "doug-extension";
const TAB_BEAT_MS = 30_000;

export interface ExtensionBridgeHost {
  getState: () => ExtensionPage;
  setState: (next: Partial<ExtensionPage>) => void;
  getAnnotate: () => ExtensionAnnotating;
  setAnnotate: (next: Partial<ExtensionAnnotating>) => void;
  post: (message: Record<string, unknown>) => boolean;
}

let tabLink: TabLinkState | null = null;
let tabOrg: string | null = null;
const tabListeners = new Set<() => void>();

function setTabLink(next: TabLinkState | null) {
  tabLink = next;
  for (const l of tabListeners) l();
}

async function answerTabCall(id: string, reply: unknown) {
  if (!tabOrg || !/^[0-9a-f-]{36}$/i.test(id)) return;
  await fetch(`/api/app/organizations/${tabOrg}/tab-calls/${id}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reply }),
  }).catch(() => undefined);
}

/** Extension side-panel message listener, dynamically loaded only when running inside the extension frame. */
export function mountExtensionBridge(host: ExtensionBridgeHost): void {
  const origin = extensionOrigin();
  window.addEventListener("message", (event) => {
    if (event.origin !== origin || event.source !== window.parent) return;
    const data = event.data as Record<string, unknown> | null;
    if (data?.[TAG] !== 1) return;
    if (data.type === "tab") {
      host.setState({ tab: tabInfo(data.tab) });
    } else if (data.type === "page") {
      const page = plainPage(data.page);
      host.setState(page ? { status: "ready", page, failed: false } : { status: "idle", page: null, failed: true });
    } else if (data.type === "page-error") {
      host.setState({ status: host.getState().page ? "ready" : "idle", failed: true });
    } else if (data.type === "tab-link") {
      const linkId = typeof data.linkId === "string" && /^[\w-]{8,64}$/.test(data.linkId) ? data.linkId : null;
      setTabLink(
        linkId ? { linkId, allowed: data.allowed === true, mode: data.mode === "auto" ? "auto" : "approve" } : null,
      );
    } else if (data.type === "tab-reply" && typeof data.id === "string") {
      void answerTabCall(data.id, data.reply);
    } else if (data.type === "annotate-state") {
      const active = data.active === true;
      host.setAnnotate({
        active,
        capturing: false,
        annotations: active ? (cleanAnnotations(data.annotations) ?? []) : [],
        failed: !active && typeof data.reason === "string",
      });
    } else if (data.type === "annotate-update") {
      host.setAnnotate({
        active: true,
        annotations: cleanAnnotations(data.annotations) ?? [],
        viewport: cleanViewport(data.viewport) ?? host.getAnnotate().viewport,
        failed: false,
      });
    } else if (data.type === "annotate-captured") {
      const page = pageRefOf({ page: data.page });
      host.setAnnotate({ active: false, capturing: false, annotations: [], viewport: undefined, failed: !page });
      if (page) {
        let screenshot: File | null = null;
        const mimeType =
          typeof data.mimeType === "string" && /^image\/(jpeg|png|webp)$/.test(data.mimeType)
            ? data.mimeType
            : "image/jpeg";
        if (data.screenshot instanceof ArrayBuffer && data.screenshot.byteLength > 0) {
          screenshot = new File([data.screenshot], "anotacao-pagina.jpg", { type: mimeType });
        } else if (ArrayBuffer.isView(data.screenshot) && data.screenshot.byteLength > 0) {
          const view = data.screenshot;
          const bytes = new Uint8Array(view.byteLength);
          bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
          screenshot = new File([bytes], "anotacao-pagina.jpg", { type: mimeType });
        }
        host.setState({ status: "idle", page: null, failed: false });
        setPendingAnnotatedPage(page, screenshot);
      }
    }
  });
  host.post({ type: "ready" });
}

/**
 * Keeps the extension panel's link alive in this workspace and relays agents' calls to the panel.
 * Only schedules the 30s heartbeat interval while `tabLink` is active and the document is visible.
 */
export function mountTabLinkBridge(
  host: Pick<ExtensionBridgeHost, "post">,
  orgId: string,
  onUserEvent: (listener: (event: { type: string }) => void) => () => void,
): () => void {
  tabOrg = orgId;
  const base = `/api/app/organizations/${orgId}/tab-link`;
  const send = (method: "PUT" | "DELETE", payload: Record<string, unknown>) =>
    fetch(base, {
      method,
      credentials: "same-origin",
      keepalive: method === "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  let sent: string | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopTimer = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const syncTimer = () => {
    const active = tabLink !== null && document.visibilityState !== "hidden";
    if (active && timer === undefined) {
      timer = setInterval(() => {
        if (tabLink && document.visibilityState !== "hidden") beat();
      }, TAB_BEAT_MS);
    } else if (!active) {
      stopTimer();
    }
  };

  const beat = () => {
    if (tabLink) void send("PUT", { ...tabLink });
    else if (sent) void send("DELETE", { linkId: sent });
    sent = tabLink?.linkId ?? null;
    syncTimer();
  };

  const onChange = () => beat();
  const onVisible = () => {
    if (document.visibilityState === "hidden") stopTimer();
    else if (tabLink) beat();
  };

  tabListeners.add(onChange);
  document.addEventListener("visibilitychange", onVisible);
  beat();

  const leave = () => {
    if (tabLink) void send("DELETE", { linkId: tabLink.linkId });
  };
  window.addEventListener("pagehide", leave);

  const off = onUserEvent((raw) => {
    const event = raw as { type: string; id?: unknown; linkId?: unknown; call?: unknown };
    if (event.type !== "tab.call" || typeof event.id !== "string" || !tabLink) return;
    if (event.linkId !== tabLink.linkId) return;
    const id = event.id;
    const hand = (call: unknown) => host.post({ type: "tab-call", id, call });
    if (event.call && typeof event.call === "object") hand(event.call);
    else
      void fetch(`/api/app/organizations/${orgId}/tab-calls/${id}`, { credentials: "same-origin" })
        .then((r) => (r.ok ? (r.json() as Promise<{ call: unknown }>) : null))
        .then((out) => out && hand(out.call))
        .catch(() => undefined);
  });
  // Asks the panel for its link now: it may have said it before this workspace was open.
  host.post({ type: "tab-link?" });
  return () => {
    off();
    tabListeners.delete(onChange);
    document.removeEventListener("visibilitychange", onVisible);
    stopTimer();
    window.removeEventListener("pagehide", leave);
    leave();
    if (tabOrg === orgId) tabOrg = null;
  };
}
