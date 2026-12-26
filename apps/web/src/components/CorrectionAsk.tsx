import type { Message } from "@dougbot/client";
import { Button, Input } from "@dougbot/ui";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useChannelActions } from "./channel-actions";

/**
 * My 👎 on an agent's reply becomes a private question under it: "Quer que
 * Theo refaça ou explique o que faltou?". Only on this client (the person who
 * reacted), kept per session without per-message QueryObservers; once answered
 * or dismissed it never comes back for that message (localStorage).
 */
interface AskStore {
  open: Set<string>;
  listeners: Set<() => void>;
}

const stores = new WeakMap<QueryClient, AskStore>();

function storeFor(qc: QueryClient): AskStore {
  let store = stores.get(qc);
  if (!store) {
    store = { open: new Set(), listeners: new Set() };
    stores.set(qc, store);
  }
  return store;
}

function notifyStore(store: AskStore) {
  for (const listener of store.listeners) listener();
}

const storageKey = (messageId: string) => `agentes:correction-ask:${messageId}`;

function wasDismissed(messageId: string) {
  try {
    return window.localStorage.getItem(storageKey(messageId)) === "1";
  } catch {
    return false;
  }
}

function rememberDismissed(messageId: string) {
  try {
    window.localStorage.setItem(storageKey(messageId), "1");
  } catch {
    // Private window or blocked storage: it only stays hidden until reload.
  }
}

/** `open`: my 👎 was just added (ask, unless already answered or dismissed); `clear`: taken back or turned into 👍. */
export function useCorrectionAsk() {
  const qc = useQueryClient();
  return useMemo(
    () => ({
      open: (messageId: string) => {
        if (wasDismissed(messageId)) return;
        const store = storeFor(qc);
        if (store.open.has(messageId)) return;
        store.open.add(messageId);
        notifyStore(store);
      },
      clear: (messageId: string) => {
        const store = stores.get(qc);
        if (store?.open.delete(messageId)) notifyStore(store);
      },
    }),
    [qc],
  );
}

/** The card under the agent's reply, shown only while asked. */
export function CorrectionAsk({ message, agentName }: { message: Message; agentName: string }) {
  const qc = useQueryClient();
  const subscribe = useCallback(
    (listener: () => void) => {
      const store = storeFor(qc);
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    [qc],
  );
  const open = useSyncExternalStore(
    subscribe,
    () => stores.get(qc)?.open.has(message.id) ?? false,
    () => false,
  );
  const actions = useChannelActions();
  if (!open || !actions?.requestCorrection) return null;
  return (
    <CorrectionAskForm
      message={message}
      agentName={agentName}
      onSend={actions.requestCorrection}
      onDismiss={() => {
        rememberDismissed(message.id);
        const store = stores.get(qc);
        if (store?.open.delete(message.id)) notifyStore(store);
      }}
    />
  );
}

function CorrectionAskForm({
  message,
  agentName,
  onSend,
  onDismiss,
}: {
  message: Message;
  agentName: string;
  onSend: (message: Message, text: string) => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const titleId = `correction-ask-${message.id}`;
  return (
    <form
      className="correction-ask"
      aria-labelledby={titleId}
      onSubmit={(e) => {
        e.preventDefault();
        onSend(message, text.trim() || t("correctionAsk.defaultText"));
        setText("");
        onDismiss();
      }}
    >
      <p className="correction-ask__title" id={titleId}>
        {t("correctionAsk.title", { name: agentName })}
      </p>
      <div className="correction-ask__row">
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t("correctionAsk.placeholder")}
          aria-label={t("correctionAsk.label")}
          maxLength={2000}
        />
        {/* The field's height (40px): a field and its buttons are one row of the ruler. */}
        <Button type="submit" variant="primary">
          {t("correctionAsk.send")}
        </Button>
        <Button variant="ghost" onClick={onDismiss}>
          {t("correctionAsk.notNow")}
        </Button>
      </div>
    </form>
  );
}
