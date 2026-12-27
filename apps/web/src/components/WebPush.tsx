import type { Message } from "@dougbot/client";
import { keys, useWebPushKey } from "@dougbot/client";
import { billingHoldOf } from "@dougbot/client/lib/billing";
import { MAX_PUSH_OFFERS, type PushPermissionLike, pushAskAt, pushOffersFrom } from "@dougbot/client/lib/push-offer";
import { useQuery } from "@tanstack/react-query";
import { createContext, lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { STORAGE_KEYS, sessionStore, storage } from "@/lib/storage";
import { useToast } from "@/lib/toast";
import {
  canOfferWebPush,
  disableWebPush,
  enableWebPush,
  readPushEnvironment,
  readWebPushState,
  type WebPushState,
} from "@/lib/web-push";
import type { PushAskInlineProps } from "./PushAskInlineView";

export { useWebPushClear, useWebPushRefresh } from "./web-push-hooks";

const LazyPushAskInlineView = lazy(() => import("./PushAskInlineView").then((m) => ({ default: m.PushAskInlineView })));

/** Read each time, never kept here: these modules outlive the browser they first read (tests open many apps). */
const offered = () => canOfferWebPush(readPushEnvironment());

/**
 * "Avisos neste navegador" (ADR 0071): this browser's state and its switch, in Configurações › Notificações. `shown`
 * only where this browser can take notifications and the server sends them. Nothing asks for permission until the
 * person flips it.
 */
export function useBrowserNotices() {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const toast = useToast();
  const here = offered();
  const publicKey = useWebPushKey(here).data;
  const [state, setState] = useState<WebPushState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!here || publicKey === undefined) return;
    let live = true;
    void readWebPushState(publicKey).then((s) => {
      if (live) setState(s);
    });
    return () => {
      live = false;
    };
  }, [here, publicKey]);

  const change = (on: boolean) => {
    if (busy || !publicKey) return;
    setBusy(true);
    // The person chose here: the dialog never asks again in this browser.
    storage.set(STORAGE_KEYS.pushOffers, String(MAX_PUSH_OFFERS));
    // Straight from the click: the browser shows its permission prompt only during the person's gesture.
    const run = on ? enableWebPush(api, publicKey, i18n.language) : disableWebPush(api);
    run
      .then((next) => {
        // Chrome's quieter prompts may keep the request as a crossed-out bell in the address bar, with no answer:
        // without a word here the switch would just go back off.
        if (on && next === "default") toast.show(t("shell.browserNoticesUnanswered"));
        setState(next);
      })
      .catch(() => {
        toast.show(t("shell.browserNoticesFailed"), "error");
        return readWebPushState(publicKey).then(setState);
      })
      .finally(() => setBusy(false));
  };

  const shown = here && Boolean(publicKey) && state !== null && state !== "unsupported" && state !== "off-by-server";
  return { shown, on: state === "subscribed", blocked: state === "denied", busy, change };
}

const promptState = (): PushPermissionLike => {
  if (typeof Notification === "undefined") return "denied";
  return Notification.permission === "default" ? "undetermined" : Notification.permission;
};

/** The message the ask shows under, kept for the tab until it is answered: it counts as an offer once, when shown. */
const SHOWN_AT = `${STORAGE_KEYS.pushOffers}.at`;

/**
 * Where our notifications ask shows in this conversation (ADR 0071, `pushAskAt`), under the message it follows: the
 * first answer from an agent to the person, then the first request waiting on them. Never on a billing hold, never
 * where this browser can't take notifications. Shown once it counts as an offer, and stays there until answered.
 */
export function usePushAsk(messages: readonly Message[] | undefined) {
  const { org, me } = useOrg();
  const api = useApi();
  const here = offered();
  const held = billingHoldOf(org.standing) !== null;
  const [offers, setOffers] = useState(() => pushOffersFrom(storage.get(STORAGE_KEYS.pushOffers), false));
  const [shownAt, setShownAt] = useState(() => sessionStore.get(SHOWN_AT));
  const permission = promptState();
  const eligible = here && !held && offers < MAX_PUSH_OFFERS && permission === "undetermined" && Boolean(messages);
  const publicKey = useWebPushKey(eligible).data;
  const approvals = useQuery({
    queryKey: keys.approvals(org.id),
    queryFn: () => api.approvals.list(org.id),
    staleTime: 15_000,
    enabled: eligible,
  }).data;
  let found = null;
  if (eligible && publicKey && messages) {
    const pending = new Set((approvals ?? []).filter((a) => a.status === "pending").map((a) => a.id));
    found = pushAskAt(messages, me.user.id, {
      held,
      offers,
      permission,
      turnedOff: false,
      waitsOnMe: (m) => typeof m.meta?.approvalId === "string" && pending.has(m.meta.approvalId),
    });
  }
  const next = found?.messageId ?? null;
  useEffect(() => {
    if (!next || sessionStore.get(SHOWN_AT)) return;
    sessionStore.set(SHOWN_AT, next);
    setShownAt(next);
    storage.set(STORAGE_KEYS.pushOffers, String(offers + 1));
    setOffers(offers + 1);
  }, [next, offers]);
  const close = useCallback(() => {
    sessionStore.remove(SHOWN_AT);
    setShownAt(null);
  }, []);
  const messageId = shownAt && messages?.some((m) => m.id === shownAt) ? shownAt : null;
  // Read by every message row (memoized): it changes only when the message it shows under does.
  return useMemo(() => ({ messageId, close }), [messageId, close]);
}

/** The conversation's ask (`usePushAsk`), for its message rows. */
export const PushAskContext = createContext<ReturnType<typeof usePushAsk> | null>(null);

/**
 * The ask itself, under the agent's answer: what a notification from it looks like, that it comes with the tab
 * closed, "Ativar avisos" (the browser's prompt, from that click) and "Agora não".
 */
export function PushAskInline(props: PushAskInlineProps) {
  return (
    <Suspense fallback={null}>
      <LazyPushAskInlineView {...props} />
    </Suspense>
  );
}
