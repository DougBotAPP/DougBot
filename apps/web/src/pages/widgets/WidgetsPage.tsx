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
import { mountWidgets, type WidgetsController, type WidgetsView } from "./app.js";
import contentCss from "./content.shadow.css?inline";
import "./widgets-page.css";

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
    const sheet = document.createElement("style");
    sheet.textContent = contentCss;
    const panel = document.createElement("div");
    panel.className = "widget-space";
    panel.innerHTML = '<div id="app"></div><div id="toast" class="toast" role="status" aria-live="polite"></div>';
    root.replaceChildren(sheet, panel);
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
