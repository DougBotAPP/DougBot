import { useAuthConfig } from "@dougbot/client";
import {
  Button,
  DOUG_LOGO_URL,
  EmptyState,
  Menu,
  MenuItem,
  onThemeChange,
  PageHeader,
  Segmented,
  switchTheme,
} from "@dougbot/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import type { WidgetsController, WidgetsView } from "./app.js";
import "./widgets-page.css";

let cachedShadowCss: string | null = null;
let cachedShadowSheet: CSSStyleSheet | null = null;
let shadowCssPromise: Promise<string> | null = null;

function loadShadowCss(): Promise<string> {
  if (cachedShadowCss !== null) return Promise.resolve(cachedShadowCss);
  shadowCssPromise ??= import("./content.shadow.css?inline")
    .then((m) => {
      cachedShadowCss = typeof m.default === "string" ? m.default : "";
      return cachedShadowCss;
    })
    .catch((error) => {
      shadowCssPromise = null;
      throw error;
    });
  return shadowCssPromise;
}

function applyShadowCss(root: ShadowRoot, css: string): HTMLStyleElement | null {
  if (!css) return null;
  if (
    typeof CSSStyleSheet !== "undefined" &&
    typeof CSSStyleSheet.prototype.replaceSync === "function" &&
    "adoptedStyleSheets" in root
  ) {
    if (!cachedShadowSheet) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      cachedShadowSheet = sheet;
    }
    root.adoptedStyleSheets = [cachedShadowSheet];
    return null;
  }
  const sheet = document.createElement("style");
  sheet.textContent = css;
  return sheet;
}

export function WidgetsPage() {
  const { org, me } = useOrg();
  const auth = useAuthConfig();
  const { i18n } = useTranslation();
  if (auth.isLoading) return <LoadingCards count={2} />;
  if (!auth.data?.homeWidgets)
    return (
      <EmptyState
        size="page"
        icon="grid"
        title={i18n.language.startsWith("pt") ? "Widgets indisponíveis" : "Widgets unavailable"}
      />
    );
  return <WidgetsWorkspace key={org.id + me.user.id} orgId={org.id} userId={me.user.id} locale={i18n.language} />;
}

export function WidgetsWorkspace({ orgId, userId, locale }: { orgId: string; userId: string; locale: string }) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<WidgetsController | null>(null);
  const [view, setView] = useState<WidgetsView | null>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const root = el.shadowRoot ?? el.attachShadow({ mode: "open" });
    let disposed = false;
    let off: (() => void) | null = null;
    let tab: WidgetsController | null = null;
    void Promise.all([loadShadowCss(), import("./app.js")]).then(([css, { mountWidgets }]) => {
      if (disposed) return;
      const styleEl = applyShadowCss(root, css);
      const panel = document.createElement("div");
      panel.className = "widget-space";
      panel.innerHTML = '<div id="app"></div><div id="toast" class="toast" role="status" aria-live="polite"></div>';
      if (styleEl) root.replaceChildren(styleEl, panel);
      else root.replaceChildren(panel);
      const theme = () => {
        switchTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark", panel);
      };
      theme();
      off = onThemeChange(theme);
      tab = mountWidgets(root, { orgId, userId, locale, logo: DOUG_LOGO_URL, onView: setView });
      controller.current = tab;
    });
    return () => {
      disposed = true;
      off?.();
      tab?.dispose();
      controller.current = null;
      root.replaceChildren();
    };
  }, [orgId, userId, locale]);
  const pt = locale.startsWith("pt");
  const history = pt ? "Conversas anteriores" : "Previous chats";
  const path = view?.path ?? "/widgets";
  const current =
    path === "/ajustes"
      ? "models"
      : path.startsWith("/editor/")
        ? "editor"
        : path === "/chat" || path.startsWith("/widget/")
          ? "chat"
          : "list";
  return (
    <div className="page page--full widgets-page">
      <PageHeader
        title={t("widgets.tab")}
        count={view ? `${view.count} / 5` : undefined}
        actions={
          <>
            {view && view.conversations.length > 0 && (
              <Menu label={history} align="end" trigger={<Button variant="ghost" icon="clock" aria-label={history} />}>
                {view.conversations.map((c) => (
                  <MenuItem
                    key={c.id}
                    icon="message"
                    onSelect={() => controller.current?.go(`#/chat?c=${encodeURIComponent(c.id)}`)}
                  >
                    {c.label}
                  </MenuItem>
                ))}
              </Menu>
            )}
            {view && current !== "editor" && (
              <Button
                className="widgets-page__create"
                aria-label={pt ? "Criar widget" : "Create widget"}
                variant="primary"
                icon="sparkle"
                onClick={() => controller.current?.createWidget()}
              >
                {pt ? "Criar widget" : "Create widget"}
              </Button>
            )}
            {view &&
              current !== "editor" &&
              (view.count > 0 || current === "models" || view.conversations.length > 0) && (
                <Button
                  className="widgets-page__new"
                  aria-label={t("widgets.untitled")}
                  icon="plus"
                  onClick={() => controller.current?.newChat()}
                >
                  {t("widgets.untitled")}
                </Button>
              )}
          </>
        }
      >
        <Segmented
          label={t("widgets.tab")}
          size="sm"
          value={current}
          onValueChange={(v) =>
            controller.current?.go(
              { list: "#/widgets", models: "#/ajustes", chat: "#/chat", editor: view?.editorPath ?? "#/editor/novo" }[
                v
              ],
            )
          }
          options={[
            { value: "list", label: pt ? "Meus widgets" : "My widgets" },
            { value: "models", label: pt ? "Modelos" : "Templates" },
            { value: "chat", label: "Chat" },
            { value: "editor", label: "Editor" },
          ]}
        />
      </PageHeader>
      <div ref={host} className="widgets-page__content" />
    </div>
  );
}
