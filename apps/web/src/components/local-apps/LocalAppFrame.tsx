import type { AppHostController, AppPreviewDbOp, AppPreviewDbRequest, LocalAppDocument } from "@dougbot/client";
import { useApi, useMe } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { createAppHost } from "@dougbot/client/lib/local-app-host";
import { LOCAL_APP_FRAME_SANDBOX, localAppPage } from "@dougbot/client/lib/local-app-page";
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
  const hostRef = useRef<AppHostController | null>(null);
  const [ready, setReady] = useState(false);
  const initialThemeRef = useRef<"light" | "dark">(dark ? "dark" : "light");

  const token = useMemo(() => randomToken(), []);
  const page = useMemo(
    () =>
      localAppPage(doc.html, {
        appId,
        env: "draft",
        theme: initialThemeRef.current,
        locale: i18n.language,
        token,
        can: doc.can,
        libs: doc.manifest?.libs,
        libBaseUrl: typeof window !== "undefined" ? `${window.location.origin}/_doug/lib` : undefined,
      }),
    [doc.html, doc.can, doc.manifest?.libs, appId, i18n.language, token],
  );

  const { url, failed } = usePageUrl(page, ready);

  // Reset ready flag when the rendered HTML changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset readiness on every new document page
  useEffect(() => {
    setReady(false);
  }, [page]);

  // Forward live theme updates without reloading the iframe state.
  useEffect(() => {
    hostRef.current?.setTheme(dark ? "dark" : "light");
  }, [dark, ready]);

  useEffect(() => {
    let alive = true;

    const handleRpc = async (
      method: string,
      params: Record<string, unknown>,
      engaged: boolean,
    ): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }> => {
      try {
        // Database preview operations against draft environment.
        if (method.startsWith("doug/db/")) {
          const op = method.slice("doug/db/".length);
          if (PREVIEW_DB_OPS.has(op)) {
            const req: AppPreviewDbRequest = {
              collection: typeof params.collection === "string" ? params.collection : "",
              env: "draft",
              ...(typeof params.id === "string" ? { id: params.id } : {}),
              ...(params.data && typeof params.data === "object"
                ? { data: params.data as Record<string, unknown> }
                : {}),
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
            if (op === "create" || op === "update" || op === "delete") {
              hostRef.current?.emit({ orgId, appId, env: "draft", collection: req.collection, rev: doc.rev });
            }
            return { ok: true, result: res.result };
          }
        }

        // Workspace preview auth context (returns AppShellPerson | null directly).
        if (method === "doug/auth/me" || method === "doug/auth/signIn") {
          const user = me?.user
            ? {
                kind: "member" as const,
                id: me.user.id,
                email: me.user.email,
                name: me.user.name,
                role: doc.app.canPublish ? "admin" : "user",
                team: true,
              }
            : null;
          return { ok: true, result: user };
        }
        if (method === "doug/auth/signOut") {
          return { ok: true, result: null };
        }

        // Safe file download gated by host user activation (`createAppHost`).
        if (method === "doug/download") {
          const filename = sanitizeFilename(params.filename);
          const rawContent = typeof params.content === "string" ? params.content : JSON.stringify(params.content ?? "");
          let blobPart: BlobPart = rawContent;
          if (params.encoding === "base64") {
            try {
              blobPart = Uint8Array.from(atob(rawContent), (ch) => ch.charCodeAt(0));
            } catch {
              return { ok: false, error: { code: "invalid_request", message: "Invalid base64 download payload" } };
            }
          }
          const rawMime = typeof params.mimeType === "string" ? params.mimeType.trim() : "text/plain;charset=utf-8";
          const mime = BLOCKED_DOWNLOAD_MIME.test(rawMime) ? "application/octet-stream" : rawMime;
          const blob = new Blob([blobPart], { type: mime });
          if (blob.size > MAX_DOWNLOAD_BYTES) {
            return { ok: false, error: { code: "invalid_request", message: "Download exceeds size limit" } };
          }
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
        return await api.localApps.rpc(orgId, appId, {
          method: method.replace(/^doug\//, "dougbot/"),
          params,
          engaged,
        });
      } catch (err) {
        return { ok: false, error: { code: "rpc_error", message: errorText(t, err) } };
      }
    };

    const host = createAppHost(frameRef, {
      appId,
      token,
      env: "draft",
      theme: initialThemeRef.current,
      locale: i18n.language,
      ...(typeof window !== "undefined"
        ? {
            page: {
              addEventListener: (type, fn, capture) => window.addEventListener(type, fn as EventListener, capture),
              removeEventListener: (type, fn, capture) => window.removeEventListener(type, fn as EventListener, capture),
              navigator: window.navigator,
            },
          }
        : {}),
      onReady: () => {
        if (alive) setReady(true);
      },
      onRoute: (path) => onRoute?.(path),
      rpc: ({ method, params, engaged }) => handleRpc(method, params ?? {}, Boolean(engaged)),
    });
    hostRef.current = host;

    return () => {
      alive = false;
      if (hostRef.current === host) hostRef.current = null;
      host.dispose();
    };
  }, [api, orgId, appId, doc.rev, doc.app.canPublish, me, token, t, i18n.language, onRoute, onPropose]);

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
      allow="fullscreen *; autoplay *; gamepad *"
      referrerPolicy="no-referrer"
    />
  );
}
