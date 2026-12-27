import { type Message, useMe, useMessages, usePostMessage } from "@dougbot/client";
import { dougCentralClientId, dougPulse } from "@dougbot/client/lib/doug-central-view";
import { Button, Composer, DougTileLogo, Icon, Skeleton } from "@dougbot/ui";
import { withoutStrayDirectives } from "@dougbot/ui/answer/cards";
import { DOUG_COLOR_HEX } from "@dougbot/ui/brand/doug-colors";
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Markdown } from "@/lib/markdown";
import { DeferredRealtimeProvider, requestRealtime } from "@/realtime/DeferredRealtimeProvider";
import { type CentralWorkspace, dougName } from "./model";
import { pulseText } from "./Roster";

export interface DougChatProps {
  workspace: CentralWorkspace;
  workspaces: CentralWorkspace[];
  onSwitch: (orgId: string) => void;
  onBack: () => void;
  onEnter: (orgId: string) => void;
}

/**
 * One Doug's conversation inside Doug Central (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18): the person's
 * real DM with that workspace's Doug, its messages live through that workspace's own socket, sent as from the
 * workspace's DM. A bar of every Doug switches between them; "Abrir workspace" goes to the full workspace.
 */
export function DougChatBody({ workspace, workspaces, onSwitch, onBack, onEnter }: DougChatProps) {
  const { t } = useTranslation();
  const name = dougName(workspace, t("dougCentral.dougFallback"));
  const channelId = workspace.doug?.dmChannelId ?? null;
  const style = { "--dgc-doug": DOUG_COLOR_HEX[workspace.color] } as CSSProperties;
  return (
    <section
      className="dgc-chat"
      style={style}
      aria-label={t("dougCentral.roster.talk", { workspace: workspace.name })}
    >
      <header className="dgc-chat__head">
        <Button variant="ghost" size="sm" icon="chevronLeft" onClick={onBack}>
          {t("dougCentral.chat.back")}
        </Button>
        <span className="dgc-chat__who">
          <DougTileLogo color={workspace.color} size={28} />
          <span className="dgc-chat__name">
            <b>{name}</b>
            <small className="dgc-ws">
              {workspace.name} · {pulseText(t, dougPulse(workspace))}
            </small>
          </span>
        </span>
        <Button size="sm" icon="arrowUpRight" onClick={() => onEnter(workspace.orgId)}>
          {t("dougCentral.chat.openWorkspace")}
        </Button>
      </header>
      <nav className="dgc-mininav" aria-label={t("dougCentral.roster.label")}>
        {workspaces.map((w) => (
          <button
            key={w.orgId}
            type="button"
            className="dgc-mininav__item"
            aria-current={w.orgId === workspace.orgId || undefined}
            aria-label={t("dougCentral.chat.switchTo", { workspace: w.name })}
            disabled={!w.doug || w.state === "unavailable"}
            onClick={() => onSwitch(w.orgId)}
          >
            <DougTileLogo color={w.color} size={20} />
            <span className="dgc-mininav__text">
              <b>{dougName(w, t("dougCentral.dougFallback"))}</b>
              <small className="dgc-ws">{w.name}</small>
            </span>
            {w.decisions > 0 && <span className="dgc-count">{w.decisions}</span>}
          </button>
        ))}
      </nav>
      {channelId ? (
        <DeferredRealtimeProvider orgId={workspace.orgId}>
          <Conversation key={`${workspace.orgId}:${channelId}`} workspace={workspace} channelId={channelId} />
        </DeferredRealtimeProvider>
      ) : (
        <div className="dgc-chat__none">
          <p>{t("dougCentral.chat.noDm")}</p>
          <Button icon="arrowUpRight" onClick={() => onEnter(workspace.orgId)}>
            {t("dougCentral.chat.openWorkspace")}
          </Button>
        </div>
      )}
    </section>
  );
}

/** What a list of the DM shows: its main messages with words, never a run's quiet first line or another's thread. */
const shownInChat = (m: Message) =>
  m.threadId === null && m.body.trim().length > 0 && !(m.meta as { ack?: unknown } | undefined)?.ack;

function Conversation({ workspace, channelId }: { workspace: CentralWorkspace; channelId: string }) {
  const { t } = useTranslation();
  const me = useMe().data;
  const messages = useMessages(workspace.orgId, channelId);
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);
  const feed = useRef<HTMLOListElement>(null);
  const post = usePostMessage(workspace.orgId, channelId, {
    me: { id: me?.user.id ?? "" },
    onFailed: () => setFailed(true),
  });
  // Messages arrive over this workspace's own socket while the conversation is open.
  useEffect(() => {
    requestRealtime();
  }, []);
  const list = (messages.data ?? []).filter(shownInChat);
  const last = list[list.length - 1]?.id;
  useLayoutEffect(() => {
    const el = feed.current;
    if (el && last) el.scrollTop = el.scrollHeight;
  }, [last]);
  const canTalk = workspace.canTalk && workspace.state === "ok";
  const name = dougName(workspace, t("dougCentral.dougFallback"));
  return (
    <>
      <div className="dgc-dialogue vd-card">
        {messages.isPending ? (
          <div className="dgc-dialogue__loading" aria-busy="true">
            <Skeleton height={44} />
            <Skeleton height={64} />
          </div>
        ) : messages.isError ? (
          <p className="dgc-notice" role="alert">
            <Icon name="alert" size={16} />
            <span>{t("dougCentral.chat.loadFailed")}</span>
          </p>
        ) : list.length === 0 ? (
          <p className="dgc-dialogue__empty">{t("dougCentral.chat.empty")}</p>
        ) : (
          <ol className="dgc-dialogue__list" ref={feed} aria-live="polite">
            {list.map((m) => {
              const mine = m.author.type === "person" && m.author.id === me?.user.id;
              const body = m.author.type === "agent" ? withoutStrayDirectives(m.body) : m.body;
              return (
                <li key={m.id} className="dgc-msg" data-mine={mine || undefined} data-local={m.local || undefined}>
                  {!mine && (
                    <span className="dgc-msg__who">
                      <DougTileLogo color={workspace.color} size={20} />
                      <b>{m.author.type === "agent" ? name : ""}</b>
                    </span>
                  )}
                  <div className="dgc-msg__body">
                    <Markdown source={body} variant="message" />
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
      {failed && (
        <p className="dgc-hint" role="alert">
          {t("dougCentral.chat.sendFailed")}
        </p>
      )}
      {canTalk ? (
        <Composer
          className="dgc-command__box dgc-chat__composer"
          value={text}
          onChange={setText}
          label={t("dougCentral.chat.switchTo", { workspace: workspace.name })}
          placeholder={t("dougCentral.composer.placeholderOne", { workspace: workspace.name })}
          sendLabel={t("dougCentral.composer.send")}
          onSend={(body) => {
            setFailed(false);
            setText("");
            post.mutate({ body, clientId: dougCentralClientId() });
          }}
        />
      ) : (
        <p className="dgc-notice dgc-notice--quiet">
          <Icon name="lock" size={16} />
          <span>{t("dougCentral.chat.cantTalk")}</span>
        </p>
      )}
    </>
  );
}
