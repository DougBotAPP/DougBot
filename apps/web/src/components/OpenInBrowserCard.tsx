import type { Message } from "@dougbot/client";
import { cacheMessageMeta } from "@dougbot/client";
import { type BrowserOpenRequest, type OpenInBrowserCard, openInBrowserState } from "@dougbot/client/lib/action-cards";
import { errorText } from "@dougbot/client/lib/errors";
import { EventPillAction } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { RequestDone, RequestOpen, useExpired } from "@/components/RequestCard";
import { CHROME_EXTENSION_URL } from "@/components/XReplies";
import { useDirectory } from "@/hooks/useDirectory";
import { inDesktopApp } from "@/lib/desktop-env";
import { inlineWords } from "@/lib/markdown";
import "./sign-document.css";

/**
 * Whether the DougBot Chrome extension runs on this page: its content script on the server's own site marks
 * `<html data-dougbot-extension>` and says `dougbot-extension` on the window, which may come after the first draw.
 */
const extensionHere = () =>
  typeof document !== "undefined" && Boolean(document.documentElement.dataset.dougbotExtension);

export function useDougbotExtension(): boolean {
  const [here, setHere] = useState(extensionHere);
  useEffect(() => {
    const update = () => setHere(extensionHere());
    update();
    window.addEventListener("dougbot-extension", update);
    return () => window.removeEventListener("dougbot-extension", update);
  }, []);
  return here;
}

/**
 * "Abrir no meu navegador" (`person_browser_open`, docs/adr/doug-0079-person-browser.md, addendum 2026-12-18) as a
 * waiting pill. For the person asked, in Chrome with the DougBot extension, the button carries the request in its
 * `data-dougbot-*` attributes: the extension's script on this page opens the site in a new tab with the panel beside
 * it, and the agent goes on by itself once the panel says so (the card turns `opened`). Without the extension the
 * button installs it. The desktop app has no extension: the card says to open the conversation in Chrome. "Agora não"
 * ends the agent's wait. Anyone else reads whose tap it waits on.
 */
export function OpenInBrowserCardView({ message, card }: { message: Message; card: OpenInBrowserCard }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const api = useApi();
  const qc = useQueryClient();
  const extension = useDougbotExtension();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const passed = useExpired(card.request.until);
  const state = openInBrowserState(card, me.user.id, passed ? Number.POSITIVE_INFINITY : Date.now());
  const host = card.request.host;
  const title = t("actionCard.open_in_browser.title", { host });
  // The card turns as soon as the server answers: the event that says the same may come a moment later.
  const turned = (request: BrowserOpenRequest) =>
    cacheMessageMeta(qc, org.id, message.channelId, message.id, (meta) => {
      const was = (meta.actionCard ?? {}) as { params?: Record<string, unknown> };
      return { actionCard: { ...was, params: { ...(was.params ?? {}), request } } };
    });
  const decline = useMutation({
    meta: { silent: true },
    mutationFn: () => {
      const opens = api.browserOpens;
      if (!opens) throw new Error("unavailable");
      return opens.decline(org.id, card.request.id);
    },
    onMutate: () => setError(null),
    onSuccess: turned,
    onError: (err) => setError(errorText(t, err)),
  });
  // "Abrindo no Chrome…" lasts until the card turns, or a while: a tab closed before the panel came leaves it open.
  useEffect(() => {
    if (!opening) return;
    const timer = setTimeout(() => setOpening(false), 20_000);
    return () => clearTimeout(timer);
  }, [opening]);

  if (state === "opened") {
    return (
      <RequestDone done label={title}>
        {t("actionCard.open_in_browser.opened")}: <b>{host}</b>
      </RequestDone>
    );
  }
  if (state === "declined" || state === "expired") {
    return (
      <RequestDone done={false} label={title}>
        {t(state === "declined" ? "actionCard.open_in_browser.declined" : "actionCard.open_in_browser.expired", {
          host,
        })}
      </RequestDone>
    );
  }
  const mine = state === "open";
  const person = card.forUserId ? dir.memberById.get(card.forUserId)?.name : undefined;
  const desktop = inDesktopApp();
  const hint = !mine
    ? person
      ? t("actionCard.open_in_browser.waitingFor", { name: person, host })
      : null
    : desktop
      ? t("actionCard.open_in_browser.inChrome")
      : extension
        ? null
        : t("actionCard.open_in_browser.install_hint");
  const actions =
    mine && !desktop ? (
      <>
        <EventPillAction onClick={() => decline.mutate()} disabled={decline.isPending}>
          {t("actionCard.open_in_browser.decline")}
        </EventPillAction>
        {extension ? (
          <EventPillAction
            primary
            disabled={opening || decline.isPending}
            data-dougbot-open={card.request.id}
            data-dougbot-url={card.request.url}
            data-dougbot-org={org.id}
            data-dougbot-agent={card.request.agentId}
            // The extension's script opens the tab on this same click: the app only says it is on its way.
            onClick={() => setOpening(true)}
          >
            {opening ? t("actionCard.open_in_browser.opening") : t("actionCard.open_in_browser.open")}
          </EventPillAction>
        ) : (
          <EventPillAction
            primary
            disabled={decline.isPending}
            onClick={() => window.open(CHROME_EXTENSION_URL, "_blank", "noopener,noreferrer")}
          >
            {t("actionCard.open_in_browser.install")}
          </EventPillAction>
        )}
      </>
    ) : mine && desktop ? (
      <EventPillAction onClick={() => decline.mutate()} disabled={decline.isPending}>
        {t("actionCard.open_in_browser.decline")}
      </EventPillAction>
    ) : undefined;
  return (
    <RequestOpen
      mine={mine}
      icon="globe"
      label={title}
      action={actions}
      below={
        card.why || hint || error ? (
          <>
            {card.why && <p>{inlineWords(card.why)}</p>}
            {hint && <p>{hint}</p>}
            {error && (
              <p className="sign-card__error" role="alert">
                {error}
              </p>
            )}
          </>
        ) : undefined
      }
    >
      {title}
    </RequestOpen>
  );
}
