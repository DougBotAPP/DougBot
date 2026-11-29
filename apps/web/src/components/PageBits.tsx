import { type PageRef, pageHost } from "@dougbot/client/lib/page-ref";
import { Icon } from "@dougbot/ui";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  besideClick,
  dropBesidePage,
  inExtension,
  readBesidePage,
  startTabLinkBridge,
  useExtensionPage,
} from "@/lib/extension";
import { useRealtimeConnection } from "@/realtime/context";

/*
 * The web page beside the conversation in the browser extension's side panel (docs/adr/doug-0078-browser-extension.md):
 * the bar over the composer that sends it with the next message, and the line over a message sent with one.
 */

/**
 * Over the composer in the side panel: "Usar esta página" for the tab beside it; once read, the page as "Respondendo
 * a" looks, with its × to drop it. Nothing outside the extension, nor while the tab beside is no web page.
 */
export function PageBar({ onDrop }: { onDrop?: () => void }) {
  const { t } = useTranslation();
  const beside = useExtensionPage();
  if (!inExtension()) return null;
  if (beside.status === "ready" && beside.page) {
    return (
      <div className="composer-quote composer-page" role="note">
        <Icon name="globe" size={16} />
        <span className="composer-quote__who composer-page__title">
          {t("channel.page.attached", { title: beside.page.title })}
        </span>
        <button
          type="button"
          className="composer-reply__close"
          aria-label={t("channel.page.drop")}
          onClick={() => {
            dropBesidePage();
            onDrop?.();
          }}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
    );
  }
  if (beside.status === "reading") {
    return (
      <div className="composer-quote composer-page" role="status">
        <Icon name="spinner" size={16} />
        <span className="composer-quote__who">{t("channel.page.reading")}</span>
      </div>
    );
  }
  if (!beside.tab) return null;
  return (
    <button type="button" className="composer-quote composer-page composer-page--use" onClick={readBesidePage}>
      <Icon name="globe" size={16} />
      <span className="composer-quote__who">{t("channel.page.use")}</span>
      <span className="composer-page__host">{beside.failed ? t("channel.page.failed") : pageHost(beside.tab.url)}</span>
    </button>
  );
}

/** The line over a message sent with a page: the site and the page's title; it opens the page (beside, in the panel). */
export function PageRefLine({ page }: { page: PageRef }) {
  const { t } = useTranslation();
  const host = pageHost(page.url);
  return (
    <a
      href={page.url}
      target="_blank"
      rel="noopener noreferrer"
      className="msg-quote msg-page"
      aria-label={t("channel.page.line", { title: page.title, host })}
      onClick={(e) => besideClick(e, page.url)}
    >
      <Icon name="globe" size={14} />
      <span className="msg-quote__who" aria-hidden="true">
        {host}
      </span>
      <span className="msg-quote__excerpt" aria-hidden="true">
        {page.title}
      </span>
    </a>
  );
}

/**
 * In the side panel: the panel's link to this workspace for agents that act in the person's browser
 * (docs/adr/doug-0079-person-browser.md). Draws nothing.
 */
export function TabLinkBridge({ orgId }: { orgId: string }) {
  const connection = useRealtimeConnection();
  useEffect(() => {
    if (!connection || !inExtension()) return;
    return startTabLinkBridge(orgId, (listener) => connection.onUserEvent(listener));
  }, [connection, orgId]);
  return null;
}
