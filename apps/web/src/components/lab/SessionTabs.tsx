/*
 * Chrome-like session tabs in a conversation's header (docs/adr/doug-0045-simple-mode.md, docs/adr/doug-0056-conversation-sessions.md):
 * open sessions sit side-by-side so switching between them is one click, "+" opens a new tab on the right, "×" closes a
 * tab (switching to the neighbor when closing the active one, or replacing the sole tab from earlier history), and "⌄"
 * holds closed/earlier sessions so nothing is ever lost.
 */
import { sessionTitle, useMessages, useReopenSession, useSessions, useStartSession } from "@dougbot/client";
import { formatShortDate } from "@dougbot/client/lib/format";
import { sessionFresh } from "@dougbot/client/lib/session-fresh";
import { cx, Icon, Menu, MenuItem } from "@dougbot/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "../org-context";
import {
  closeTabTarget,
  readOpenTabKeys,
  resolveSessionTabs,
  sameTabKeys,
  sessionKey,
  sessionStorageKey,
  writeOpenTabKeys,
} from "./session-tabs-state";

export function SessionTabs({ channelId, name }: { channelId: string; name: string }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const sessions = useSessions(org.id, channelId);
  const loaded = useMessages(org.id, channelId, true).data;
  const start = useStartSession(org.id, channelId);
  const reopen = useReopenSession(org.id, channelId);

  const storageKey = sessionStorageKey(org.id, channelId);
  const [storedKeys, setStoredKeys] = useState<string[] | null>(() => readOpenTabKeys(storageKey));
  const activeTabRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setStoredKeys(readOpenTabKeys(storageKey));
  }, [storageKey]);

  const list = sessions.data ?? [];
  const { open, closed, keys } = useMemo(() => resolveSessionTabs(list, storedKeys), [list, storedKeys]);

  useEffect(() => {
    if (!sessions.data) return;
    if (sameTabKeys(storedKeys, keys)) return;
    setStoredKeys(keys);
    writeOpenTabKeys(storageKey, keys);
  }, [keys, sessions.data, storageKey, storedKeys]);

  const current = open.find((s) => s.current) ?? list.find((s) => s.current) ?? null;
  const currentKey = current ? sessionKey(current.id) : null;

  useEffect(() => {
    if (!currentKey) return;
    activeTabRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [currentKey]);

  if (!api.sessions) return null;

  const fresh = sessionFresh(current, loaded);
  const labelOf = (s: {
    title: string | null;
    id: string | null;
    summary?: Parameters<typeof sessionTitle>[0]["summary"];
  }) =>
    sessionTitle(s)?.trim() || s.title?.trim() || (s.id === null ? t("lab.sessionFirst") : t("lab.sessionUntitled"));
  const currentTitle = current ? (fresh ? t("lab.sessionNew") : labelOf(current)) : t("lab.sessionFirst");
  const newLabel = t("lab.sessionNewWith", { name });

  const commitKeys = (nextKeys: string[]) => {
    setStoredKeys(nextKeys);
    writeOpenTabKeys(storageKey, nextKeys);
  };

  const handleActivate = (sessionId: string | null) => {
    if (reopen.isPending) return;
    reopen.mutate(sessionId);
  };

  const handleClose = (closingKey: string) => {
    if (reopen.isPending) return;
    const { nextKeys, reopenId } = closeTabTarget(open, closed, closingKey);
    commitKeys(nextKeys);
    if (reopenId !== undefined) reopen.mutate(reopenId);
  };

  const handleReopenFromMenu = (s: { id: string | null }) => {
    if (reopen.isPending) return;
    const key = sessionKey(s.id);
    if (!keys.includes(key)) commitKeys([...keys, key]);
    reopen.mutate(s.id);
  };

  const canClose = open.length > 1 || closed.length > 0;

  return (
    <div className="lab-sessions">
      <div
        className="lab-sessions__strip"
        role="tablist"
        aria-label={t("lab.sessions")}
        onWheel={(e) => {
          const el = e.currentTarget;
          if (el.scrollWidth <= el.clientWidth) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            el.scrollLeft += e.deltaY;
          }
        }}
      >
        {open.length === 0 ? (
          <span className="lab-sessions__tab" title={currentTitle} aria-current="true">
            <Icon name="thread" size={16} />
            <span className="lab-sessions__title">{currentTitle}</span>
          </span>
        ) : (
          open.map((tab) => {
            const key = sessionKey(tab.id);
            const isActive = tab.current;
            const title = isActive && fresh ? t("lab.sessionNew") : labelOf(tab);
            return (
              <div
                key={key}
                ref={isActive ? activeTabRef : undefined}
                className={cx("lab-sessions__tab", !isActive && "lab-sessions__tab--idle")}
                title={title}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="lab-sessions__select"
                  disabled={reopen.isPending}
                  onClick={() => {
                    if (!isActive) handleActivate(tab.id);
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1 && canClose) {
                      e.preventDefault();
                      handleClose(key);
                    }
                  }}
                >
                  <Icon name="thread" size={16} />
                  <span className="lab-sessions__title">{title}</span>
                </button>
                {canClose && (
                  <button
                    type="button"
                    className="lab-sessions__close"
                    aria-label={t("lab.sessionClose")}
                    title={t("lab.sessionClose")}
                    disabled={reopen.isPending}
                    onClick={() => handleClose(key)}
                  >
                    <Icon name="close" size={14} />
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
      <button
        type="button"
        className="lab-sessions__btn"
        aria-label={newLabel}
        title={fresh ? t("lab.sessionAlreadyNew") : newLabel}
        disabled={fresh || start.isPending}
        onClick={() => start.mutate()}
      >
        <Icon name="plus" size={18} />
      </button>
      {closed.length > 0 && (
        <Menu
          align="start"
          label={t("lab.sessions")}
          trigger={
            <button
              type="button"
              className="lab-sessions__btn"
              aria-label={t("lab.sessions")}
              title={t("lab.sessions")}
            >
              <Icon name="chevronDown" size={18} />
            </button>
          }
        >
          {closed.map((s) => (
            <MenuItem
              key={s.id ?? "first"}
              icon="thread"
              description={formatShortDate(i18n.language, s.startedAt)}
              onSelect={() => handleReopenFromMenu(s)}
            >
              {labelOf(s)}
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  );
}
