import type { AppHostController, AppHostMessage, AppHostOptions, LocalAppRpcResponse } from "../local-apps/types";
import { parseLocalAppMessage } from "./local-app-page";

/**
 * The host's half of an app's bridge, one for the preview in the workspace and the published app's own page
 * (docs/adr/doug-0191-published-apps.md). What the frame sends is a stranger's: its window is checked on every message,
 * and whether a person just touched the page is read from the host's own browser, never from what the app says.
 */

interface FrameWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}
interface Frame {
  readonly contentWindow: FrameWindow | null;
}
/** The frame, a React ref to it, or a way to get it: the element may change while the host stands. */
export type AppFrameSource = Frame | { readonly current: Frame | null } | (() => Frame | null);

/** What this module uses of a browser, so the shared code stays readable outside one. */
interface HostPage {
  addEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
  readonly navigator?: { readonly userActivation?: { readonly isActive: boolean } };
}

export interface AppHostExtras {
  /** `mode` says whether the app added a step to go back to or wrote over the one it was on. */
  onRoute?: (path: string, mode: "push" | "replace") => void;
  /** The collections the app listens to now: a host opens its feed with the first and closes it with the last. */
  onSubscriptions?: (collections: readonly string[]) => void;
  /** The browser's window; a test's own. */
  page?: HostPage;
  now?: () => number;
}

/** How long a touch counts: a click that saves a record first still downloads its receipt. */
const ENGAGED_MS = 10_000;
const MAX_IN_FLIGHT = 64;
const MAX_SUBSCRIPTIONS = 20;
const MAX_ERRORS = 20;
/** What only a person's own touch may start: each leaves the page, spends something or speaks for them. */
const NEEDS_PERSON = /* @__PURE__ */ new Set([
  "doug/auth/signIn",
  "doug/auth/signOut",
  "doug/download",
  "doug/agent/trigger",
  "doug/agent/propose",
]);

/** An app's path as the host takes it: rooted, short, with no dot-segment traversal or path to another site. */
export function appRoute(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 512 || !raw.startsWith("/")) return null;
  if (raw.startsWith("//") || raw.includes("\\")) return null;
  for (const ch of raw) if (ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f) return null;
  const pathOnly = raw.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return null;
  }
  if (decoded.startsWith("//") || decoded.includes("\\")) return null;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(pathOnly) || /(?:^|\/)\.\.?(?:\/|$)/.test(decoded)) return null;
  if (/^\/_doug(?:\/|$)/i.test(pathOnly) || /^\/_doug(?:\/|$)/i.test(decoded)) return null;
  return raw;
}

const refused = (code: string, message: string): LocalAppRpcResponse => ({ ok: false, error: { code, message } });

export function createAppHost(
  source: AppFrameSource,
  options: Omit<AppHostOptions, "onRoute"> & AppHostExtras,
): AppHostController {
  const page = options.page ?? (globalThis as unknown as HostPage);
  const now = options.now ?? Date.now;
  const { token } = options;
  let theme = options.theme;
  let route = "/";
  let disposed = false;
  let inFlight = 0;
  let errors = 0;
  let touchedAt = Number.NEGATIVE_INFINITY;
  const subscribed = new Set<string>();

  const frameWindow = (): FrameWindow | null => {
    const frame = typeof source === "function" ? source() : "current" in source ? source.current : source;
    return frame?.contentWindow ?? null;
  };
  type Outgoing = AppHostMessage extends infer M
    ? M extends unknown
      ? Omit<M, "dougbotAppHost" | "token">
      : never
    : never;
  const send = (message: Outgoing) => {
    if (disposed) return;
    try {
      // "*": the frame's origin is opaque, so there is no name to send to. Nothing secret goes this way.
      frameWindow()?.postMessage({ dougbotAppHost: 1, token, ...message }, "*");
    } catch {
      // The frame went away, or what came back can't be copied to it.
    }
  };

  // A touch inside the frame activates the pages around it too, the browser's own doing: it can't be forged from there.
  const touch = () => {
    touchedAt = now();
  };
  const engaged = () => {
    if (page.navigator?.userActivation?.isActive === true) touch();
    return now() - touchedAt < ENGAGED_MS;
  };

  const own = (method: string, params: Record<string, unknown>): LocalAppRpcResponse | null => {
    if (method === "doug/db/subscribe" || method === "doug/db/unsubscribe") {
      const name = params.collection;
      if (typeof name !== "string" || !/^[\w-]{1,64}$/.test(name))
        return refused("invalid_request", "Name a collection.");
      if (method === "doug/db/subscribe") {
        if (!subscribed.has(name) && subscribed.size >= MAX_SUBSCRIPTIONS)
          return refused("rate_limited", "Too many collections are being followed.");
        subscribed.add(name);
      } else subscribed.delete(name);
      options.onSubscriptions?.([...subscribed]);
      return { ok: true, result: { collections: [...subscribed] } };
    }
    if (method === "doug/route/get") return { ok: true, result: { path: route } };
    if (method === "doug/route/set" || method === "doug/route/push" || method === "doug/route/replace") {
      const path = appRoute(params.path);
      if (!path) return refused("invalid_request", "That isn't a path of this app.");
      const mode = method === "doug/route/push" ? "push" : "replace";
      if (path !== route) {
        route = path;
        options.onRoute?.(path, mode);
      }
      return { ok: true, result: { path } };
    }
    return null;
  };

  const answer = async (method: string, params: Record<string, unknown>): Promise<LocalAppRpcResponse> => {
    const done = own(method, params);
    if (done) return done;
    const person = engaged();
    if (NEEDS_PERSON.has(method) && !person)
      return refused("engagement_required", "This needs a click or a key press in the app.");
    if (method === "doug/error" && ++errors > MAX_ERRORS) return { ok: true, result: null };
    if (inFlight >= MAX_IN_FLIGHT) return refused("rate_limited", "Too many requests at once.");
    inFlight += 1;
    try {
      return await options.rpc({ method, params, engaged: person });
    } catch (error) {
      return refused("rpc_error", error instanceof Error && error.message ? error.message : "The request failed.");
    } finally {
      inFlight -= 1;
    }
  };

  const onMessage = (event: { source: unknown; data: unknown }) => {
    const from = frameWindow();
    if (disposed || !from || event.source !== from) return;
    const message = parseLocalAppMessage(event.data, token);
    if (!message) return;
    if (message.type === "ready") {
      // What changed while the page was loading.
      send({ type: "theme", theme });
      options.onReady?.();
      return;
    }
    if (message.type === "engaged") {
      engaged();
      return;
    }
    // Apps made before the SDK had one name say `dougbot/…`.
    const method = message.method.replace(/^dougbot\//, "doug/");
    void answer(method, message.params).then((res) =>
      send(
        res.ok
          ? { type: "rpc:res", id: message.id, ok: true, result: res.result }
          : { type: "rpc:res", id: message.id, ok: false, error: res.error },
      ),
    );
  };

  page.addEventListener("message", onMessage);
  page.addEventListener("pointerdown", touch, true);
  page.addEventListener("keydown", touch, true);

  return {
    dispose() {
      disposed = true;
      page.removeEventListener("message", onMessage);
      page.removeEventListener("pointerdown", touch, true);
      page.removeEventListener("keydown", touch, true);
      subscribed.clear();
    },
    setTheme(next) {
      theme = next;
      send({ type: "theme", theme });
    },
    emit(event) {
      if (event.appId === options.appId && event.env === options.env && subscribed.has(event.collection))
        send({ type: "event", event });
    },
    setRoute(path) {
      const next = appRoute(path);
      if (!next || next === route) return;
      route = next;
      send({ type: "route", path: next });
    },
  };
}
