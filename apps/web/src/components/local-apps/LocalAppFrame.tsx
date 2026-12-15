import type { AppPreviewDbOp, AppPreviewDbRequest, LocalAppDocument } from "@dougbot/client";
import { useApi, useMe } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { LOCAL_APP_FRAME_SANDBOX, localAppPage, parseLocalAppMessage } from "@dougbot/client/lib/local-app-page";
import { Spinner } from "@dougbot/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePageUrl } from "@/components/artifacts/HtmlFrame";
import { useDarkTheme } from "@/lib/grow";
import { useLocalAppsWords } from "./words";

const BLOCKED_DOWNLOAD_MIME = /html|svg|javascript|ecmascript|xml/i;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const PREVIEW_DB_OPS: ReadonlySet<string> = new Set(["list", "get", "create", "update", "delete", "aggregate"]);

function randomToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tok_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
}

function hostUserEngaged(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = (navigator as { userActivation?: { isActive?: boolean } }).userActivation;
  return Boolean(ua?.isActive);
}

function sanitizeFilename(raw: unknown): string {
  const str = typeof raw === "string" ? raw.trim() : "";
  const base = str
    .replace(/[/\\]+/g, "_")
    .replace(/[^\w.\- ()]/g, "_")
    .replace(/^\.+/, "");
  return base.slice(0, 120) || "download.txt";
}

/**
 * Sandboxed opaque-origin iframe host + authenticated `postMessage` RPC bridge for a Mini-App document.
 * Host-side engagement (`navigator.userActivation.isActive`) is enforced without trusting guest-sent flags.
 * Adapted from OpenMausBot (`src/components/published-apps/LocalAppView.tsx`, Apache-2.0).
 */
export function LocalAppFrame({
  orgId,
  appId,
  title,
  doc,
  className,
  onRoute,
  onPropose,
}: {
  orgId: string;
  appId: string;
  title: string;
  doc: LocalAppDocument;
  className?: string;
  onRoute?: (path: string) => void;
  onPropose?: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const me = useMe().data;
  const dark = useDarkTheme();
  const w = useLocalAppsWords();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const routeRef = useRef("/");
  const subscriptionsRef = useRef<Set<string>>(new Set());
  const [ready, setReady] = useState(false);
  const initialThemeRef = useRef<"light" | "dark">(dark ? "dark" : "light");

  const token = useMemo(() => randomToken(), []);
  const page = useMemo(
    () =>
      localAppPage(doc.html, {
        appId,
        theme: initialThemeRef.current,
        locale: i18n.language,
        token,
        can: doc.can,
      }),
    [doc.html, doc.can, appId, i18n.language, token],
  );

  const { url, failed } = usePageUrl(page, ready);

  // Reset ready flag when the rendered HTML changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset readiness on every new document page
  useEffect(() => {
    setReady(false);
  }, [page]);

  // Forward live theme updates without reloading the iframe state.
  useEffect(() => {
    if (!ready) return;
    try {
      frameRef.current?.contentWindow?.postMessage(
        {
          dougbotAppHost: 1,
          token,
          type: "theme",
          theme: dark ? "dark" : "light",
        },
        "*",
      );
    } catch {
      // Ignore postMessage failure if the frame is unmounting.
    }
  }, [dark, ready, token]);

  useEffect(() => {
    let alive = true;
    const reply = (payload: Record<string, unknown>) => {
      if (!alive) return;
      try {
        frameRef.current?.contentWindow?.postMessage({ dougbotAppHost: 1, token, ...payload }, "*");
      } catch {
        // Frame torn down before reply arrived.
      }
    };

    const handleRpc = async (
      method: string,
      params: Record<string, unknown>,
      engaged: boolean,
    ): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }> => {
      // Database preview operations against draft environment.
      if (method.startsWith("doug/db/")) {
        const op = method.slice("doug/db/".length);
        if (op === "subscribe") {
          const collection = typeof params.collection === "string" ? params.collection : "";
          if (!collection) return { ok: false, error: { code: "invalid_request", message: "Missing collection" } };
          subscriptionsRef.current.add(collection);
          return { ok: true, result: { subscribed: true, collection } };
        }
        if (op === "unsubscribe") {
          const collection = typeof params.collection === "string" ? params.collection : "";
          subscriptionsRef.current.delete(collection);
          return { ok: true, result: { unsubscribed: true, collection } };
        }
        if (PREVIEW_DB_OPS.has(op)) {
          const req: AppPreviewDbRequest = {
            collection: typeof params.collection === "string" ? params.collection : "",
            env: "draft",
            ...(typeof params.id === "string" ? { id: params.id } : {}),
            ...(params.data && typeof params.data === "object" ? { data: params.data as Record<string, unknown> } : {}),
            ...(typeof params.ifVersion === "number" ? { ifVersion: params.ifVersion } : {}),
            ...(Array.isArray(params.filters) ? { filters: params.filters as AppPreviewDbRequest["filters"] } : {}),
            ...(params.sort && typeof params.sort === "object"
              ? { sort: params.sort as AppPreviewDbRequest["sort"] }
              : {}),
            ...(typeof params.cursor === "string" || params.cursor === null ? { cursor: params.cursor } : {}),
            ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
            ...(params.aggregate && typeof params.aggregate === "object"
              ? { aggregate: params.aggregate as AppPreviewDbRequest["aggregate"] }
              : {}),
          };
          const res = await api.localApps.previewDb(orgId, appId, op as AppPreviewDbOp, req);
          if ((op === "create" || op === "update" || op === "delete") && subscriptionsRef.current.has(req.collection)) {
            reply({
              type: "event",
              event: { orgId, appId, env: "draft", collection: req.collection, rev: doc.rev },
            });
          }
          return { ok: true, result: res.result };
        }
      }

      // Workspace preview auth context.
      if (method === "doug/auth/me") {
        const user = me?.user
          ? {
              kind: "member",
              appUserId: me.user.id,
              memberUserId: me.user.id,
              email: me.user.email,
              name: me.user.name,
              role: doc.app.canPublish ? "admin" : "user",
              team: true,
            }
          : null;
        return { ok: true, result: { user } };
      }
      if (method === "doug/auth/signIn") {
        return { ok: true, result: { signedIn: Boolean(me?.user) } };
      }
      if (method === "doug/auth/signOut") {
        return { ok: true, result: { signedOut: false } };
      }

      // Client routing inside preview frame.
      if (method === "doug/route/get") {
        return { ok: true, result: { path: routeRef.current } };
      }
      if (method === "doug/route/set" || method === "doug/route/push" || method === "doug/route/replace") {
        const nextPath = typeof params.path === "string" && params.path.startsWith("/") ? params.path : "/";
        routeRef.current = nextPath;
        onRoute?.(nextPath);
        reply({ type: "route", path: nextPath });
        return { ok: true, result: { path: nextPath } };
      }

      // Safe file download gated by host user activation.
      if (method === "doug/download") {
        if (!engaged) {
          return {
            ok: false,
            error: { code: "engagement_required", message: "Click inside the app to download files" },
          };
        }
        const filename = sanitizeFilename(params.filename);
        const content = typeof params.content === "string" ? params.content : JSON.stringify(params.content ?? "");
        if (new TextEncoder().encode(content).byteLength > MAX_DOWNLOAD_BYTES) {
          return { ok: false, error: { code: "invalid_request", message: "Download exceeds size limit" } };
        }
        const rawMime = typeof params.mimeType === "string" ? params.mimeType.trim() : "text/plain;charset=utf-8";
        const mime = BLOCKED_DOWNLOAD_MIME.test(rawMime) ? "text/plain;charset=utf-8" : rawMime;
        const blob = new Blob([content], { type: mime });
        const href = URL.createObjectURL(blob);
        try {
          const anchor = document.createElement("a");
          anchor.href = href;
          anchor.download = filename;
          anchor.rel = "noopener";
          anchor.click();
        } finally {
          setTimeout(() => URL.revokeObjectURL(href), 1000);
        }
        return { ok: true, result: { filename } };
      }

      // Agent interactions in workspace preview.
      if (method === "doug/agent/trigger") {
        return { ok: true, result: { queued: false, preview: true } };
      }
      if (method === "doug/agent/propose") {
        const text = typeof params.text === "string" ? params.text.trim().slice(0, 2000) : "";
        if (!text) return { ok: false, error: { code: "invalid_request", message: "Missing proposal text" } };
        onPropose?.(text);
        return { ok: true, result: { proposed: true } };
      }

      // Runtime error telemetry.
      if (method === "doug/error") {
        const message = typeof params.message === "string" ? params.message.slice(0, 2048) : "App error";
        const stack = typeof params.stack === "string" ? params.stack.slice(0, 8192) : null;
        await api.localApps.reportError(orgId, appId, { rev: doc.rev, message, stack });
        return { ok: true, result: { recorded: true } };
      }

      // Legacy state & connectors RPC handled by the server gateway.
      return api.localApps.rpc(orgId, appId, { method, params, engaged });
    };

    const onMessage = (ev: MessageEvent) => {
      const targetWin = frameRef.current?.contentWindow;
      if (!targetWin || ev.source !== targetWin) return;
      const msg = parseLocalAppMessage(ev.data, token);
      if (!msg) return;

      if (msg.type === "ready") {
        setReady(true);
        return;
      }
      if (msg.type === "engaged") {
        // Ignored: engagement is determined strictly on the host via navigator.userActivation.
        return;
      }

      if (msg.type === "rpc") {
        const engaged = hostUserEngaged();
        void handleRpc(msg.method, msg.params, engaged).then(
          (res) => {
            if (res.ok) reply({ type: "rpc:res", id: msg.id, ok: true, result: res.result });
            else reply({ type: "rpc:res", id: msg.id, ok: false, error: res.error });
          },
          (err) => {
            const message = errorText(t, err);
            reply({ type: "rpc:res", id: msg.id, ok: false, error: { code: "rpc_error", message } });
          },
        );
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      alive = false;
      window.removeEventListener("message", onMessage);
    };
  }, [api, orgId, appId, doc.rev, doc.app.canPublish, me, token, t, onRoute, onPropose]);

  if (failed) {
    return (
      <div className="la-frame__state">
        <p>{w.frame.failed}</p>
      </div>
    );
  }

  if (!url) {
    return (
      <div className="la-frame__state" aria-busy="true">
        <Spinner />
        <span>{w.frame.loading}</span>
      </div>
    );
  }

  return (
    <iframe
      ref={frameRef}
      className={className ?? "la-frame"}
      src={url}
      title={title}
      sandbox={LOCAL_APP_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
    />
  );
}
