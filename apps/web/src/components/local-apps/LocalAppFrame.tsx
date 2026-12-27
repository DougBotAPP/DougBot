import type { AppHostController, AppPreviewDbOp, AppPreviewDbRequest, LocalAppDocument } from "@dougbot/client";
import { useApi, useLocalAppPreviewDb, useMe } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { createAppHost } from "@dougbot/client/lib/local-app-host";
import { LOCAL_APP_FRAME_SANDBOX, localAppPage } from "@dougbot/client/lib/local-app-page";
import { Spinner } from "@dougbot/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { appDownload } from "@/app-shell/files";
import { usePageUrl } from "@/components/artifacts/HtmlFrame";
import { useDarkTheme } from "@/lib/grow";
import { useLocalAppsWords } from "./words";

const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const PREVIEW_DB_OPS: ReadonlySet<string> = new Set(["list", "get", "create", "update", "delete", "aggregate"]);

function randomToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tok_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
}

function triggerBlobDownload(blob: Blob, filename: string) {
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
  const { mutateAsync: previewDb } = useLocalAppPreviewDb(orgId, appId);
  const me = useMe().data;
  const dark = useDarkTheme();
  const w = useLocalAppsWords();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<AppHostController | null>(null);
  const [ready, setReady] = useState(false);
  const [initialTheme] = useState<"light" | "dark">(() => (dark ? "dark" : "light"));
  const themeRef = useRef<"light" | "dark">(initialTheme);

  const token = useMemo(() => randomToken(), []);
  const page = useMemo(
    () =>
      localAppPage(doc.html, {
        appId,
        env: "draft",
        theme: initialTheme,
        locale: i18n.language,
        token,
        can: doc.can,
        libs: doc.manifest?.libs,
        libBaseUrl: typeof window !== "undefined" ? `${window.location.origin}/_doug/lib` : undefined,
      }),
    [doc.html, doc.can, doc.manifest?.libs, appId, i18n.language, token, initialTheme],
  );

  const { url, failed } = usePageUrl(page, ready);

  // Reset ready flag when the rendered HTML changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset readiness on every new document page
  useEffect(() => {
    setReady(false);
  }, [page]);

  // Forward live theme updates without reloading the iframe state.
  useEffect(() => {
    themeRef.current = dark ? "dark" : "light";
    hostRef.current?.setTheme(themeRef.current);
  }, [dark]);

  useEffect(() => {
    let alive = true;

    const runRpc = async (
      method: string,
      params: Record<string, unknown>,
      engaged: boolean,
    ): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }> => {
      // Database preview operations against draft environment.
      if (method.startsWith("doug/db/")) {
        const op = method.slice("doug/db/".length);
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
            ...(op === "aggregate"
              ? {
                  aggregate: (params.aggregate ?? {
                    op: params.op,
                    field: params.field,
                    groupBy: params.groupBy,
                    filters: params.filters,
                  }) as AppPreviewDbRequest["aggregate"],
                }
              : {}),
          };
          const res = await previewDb({ op: op as AppPreviewDbOp, input: req });
          if (op === "create" || op === "update" || op === "delete") {
            host.emit({ orgId, appId, env: "draft", collection: req.collection, rev: doc.rev });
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
        const file = appDownload(params);
        if (!file || file.blob.size > MAX_DOWNLOAD_BYTES)
          return { ok: false, error: { code: "invalid_request", message: "Invalid or oversized download" } };
        triggerBlobDownload(file.blob, file.filename);
        return { ok: true, result: { filename: file.filename } };
      }

      // Agent interactions in workspace preview.
      if (method === "doug/agent/trigger") {
        return { ok: true, result: { queued: false, preview: true } };
      }
      if (method === "doug/agent/propose") {
        const text = typeof params.text === "string" ? params.text.trim().slice(0, 2000) : "";
        if (!text) return { ok: false, error: { code: "invalid_request", message: "Missing proposal text" } };
        if (!onPropose) return { ok: true, result: { proposed: false } };
        onPropose(text);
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
    };

    const handleRpc = async (
      method: string,
      params: Record<string, unknown>,
      engaged: boolean,
    ): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }> => {
      try {
        return await runRpc(method, params, engaged);
      } catch (err) {
        return { ok: false, error: { code: "rpc_error", message: errorText(t, err) } };
      }
    };

    const host = createAppHost(frameRef, {
      appId,
      token,
      env: "draft",
      theme: themeRef.current,
      locale: i18n.language,
      ...(typeof window !== "undefined"
        ? {
            page: {
              addEventListener: (type, fn, capture) => window.addEventListener(type, fn as EventListener, capture),
              removeEventListener: (type, fn, capture) =>
                window.removeEventListener(type, fn as EventListener, capture),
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
  }, [api, previewDb, orgId, appId, doc.rev, doc.app.canPublish, me, token, t, i18n.language, onRoute, onPropose]);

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
