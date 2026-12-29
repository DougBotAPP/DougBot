import { Button, DOUG_LOGO_URL, Menu, MenuItem, onThemeChange, PageHeader, Segmented, switchTheme } from "@dougbot/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { mountWidgets, type WidgetsController, type WidgetsView } from "./app.js";
import contentCss from "./content.shadow.css?inline";
import "./widgets-page.css";

let cachedShadowSheet: CSSStyleSheet | null | undefined;

/** Parses the 86 KB widgets Shadow DOM stylesheet once per module lifetime via Constructable Stylesheets. */
function getWidgetsStyleSheet(): CSSStyleSheet | null {
  if (cachedShadowSheet !== undefined) return cachedShadowSheet;
  try {
    if (typeof CSSStyleSheet !== "undefined" && typeof CSSStyleSheet.prototype.replaceSync === "function") {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(contentCss);
      cachedShadowSheet = sheet;
      return sheet;
    }
  } catch {
    // Fall back to <style> in environments without Constructable Stylesheets.
  }
  cachedShadowSheet = null;
  return null;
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
    const panel = document.createElement("div");
    panel.className = "widget-space";
    panel.innerHTML = '<div id="app"></div><div id="toast" class="toast" role="status" aria-live="polite"></div>';
    const constructed = getWidgetsStyleSheet();
    let usedAdopted = false;
    if (constructed && "adoptedStyleSheets" in root) {
      try {
        root.adoptedStyleSheets = [constructed];
        root.replaceChildren(panel);
        usedAdopted = true;
      } catch {
        usedAdopted = false;
      }
    }
    if (!usedAdopted) {
      const sheet = document.createElement("style");
      sheet.textContent = contentCss;
      root.replaceChildren(sheet, panel);
    }
    const theme = () => {
      switchTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark", panel);
    };
    theme();
    const off = onThemeChange(theme);
    const tab = mountWidgets(root, { orgId, userId, locale, logo: DOUG_LOGO_URL, onView: setView });
    controller.current = tab;
    return () => {
      off();
      tab.dispose();
      controller.current = null;
      if (usedAdopted && "adoptedStyleSheets" in root) {
        try {
          root.adoptedStyleSheets = [];
        } catch {
          // Ignore when adoptedStyleSheets is read-only.
        }
      }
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
