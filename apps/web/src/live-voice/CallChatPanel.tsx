import { agentStateOfRun, runsInChannel, useMessages, usePostMessage } from "@dougbot/client";
import { formatTime } from "@dougbot/client/lib/format";
import { Avatar, Button, CountChip, Textarea } from "@dougbot/ui";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageBody } from "@/chat/MessageBody";
import { ActorAvatar, AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useChannelRealtime, useStreamsStructural } from "@/realtime/context";
import { MicOffIcon, ScreenOffIcon, ScreenShareIcon } from "./icons";

export interface CallPanelPerson {
  id: string;
  name: string;
  image?: string | null;
  isMe?: boolean;
  isHost?: boolean;
  muted?: boolean;
}

export interface CallPanelAgent {
  id: string;
  name: string;
  role?: string;
  sharing?: boolean;
  working?: boolean;
  holder?: boolean;
  voice?: "connecting" | "live" | "failed";
}

/**
 * Collapsible right-hand panel inside a voice call stage: lets participants read and send messages in the call's
 * conversation (reports, links, screenshots) or manage participants and screen sharing without leaving the call.
 */
export function CallChatPanel({
  channelId,
  tab,
  onTab,
  onClose,
  people,
  agents,
  onToggleScreen,
  onOpenComputer,
  onGiveWord,
  onRemoveAgent,
  onInvitePeople,
  onInviteAgent,
}: {
  channelId: string;
  tab: "chat" | "people";
  onTab: (tab: "chat" | "people") => void;
  onClose: () => void;
  people: CallPanelPerson[];
  agents: CallPanelAgent[];
  onToggleScreen?: (agentId: string, on: boolean) => void;
  onOpenComputer?: (agentId: string) => void;
  onGiveWord?: (agentId: string) => void;
  onRemoveAgent?: (agentId: string) => void;
  onInvitePeople?: () => void;
  onInviteAgent?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  useChannelRealtime(org.id, channelId, true);
  const messagesQ = useMessages(org.id, channelId, tab === "chat");
  const post = usePostMessage(org.id, channelId, { me: { id: me.user.id } });

  const activeRuns = useStreamsStructural((s) =>
    runsInChannel(s, channelId).filter((r) => agentStateOfRun(r) !== "idle"),
  );

  const visible = useMemo(
    () => (messagesQ.data ?? []).filter((m) => !m.threadId && m.body.trim().length > 0).slice(-60),
    [messagesQ.data],
  );

  const lastId = visible[visible.length - 1]?.id ?? "";
  const scrollKey = `${lastId}:${activeRuns.length}`;
  const lastScrollKey = useRef("");
  useEffect(() => {
    if (tab !== "chat") return;
    if (lastScrollKey.current === scrollKey) return;
    lastScrollKey.current = scrollKey;
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (nearBottom || el.scrollTop === 0) el.scrollTop = el.scrollHeight;
  }, [tab, scrollKey]);

  const send = () => {
    const body = draft.trim();
    if (!body || post.isPending) return;
    setDraft("");
    post.mutate({ body, clientId: crypto.randomUUID() });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  const totalCount = people.length + agents.length;

  return (
    <aside className="lv-side" aria-label={t("liveVoice.room.sideChat")}>
      <header className="lv-side__head">
        <div className="lv-side__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "chat"}
            className="lv-side__tab"
            data-active={tab === "chat" || undefined}
            onClick={() => onTab("chat")}
          >
            {t("liveVoice.room.sideChat")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "people"}
            className="lv-side__tab"
            data-active={tab === "people" || undefined}
            onClick={() => onTab("people")}
          >
            <span>{t("liveVoice.room.people")}</span>
            <CountChip size="sm">{totalCount}</CountChip>
          </button>
        </div>
        <Button size="sm" variant="ghost" iconOnly icon="close" aria-label={t("common.close")} onClick={onClose} />
      </header>

      {tab === "chat" ? (
        <>
          <div ref={scrollRef} className="lv-side__messages">
            {visible.length === 0 ? (
              <p className="lv-side__empty">{t("liveVoice.room.chatEmpty")}</p>
            ) : (
              visible.map((m) => {
                const isAgent = m.author.type === "agent";
                const agent = isAgent && m.author.id ? dir.anyAgent(m.author.id) : undefined;
                const person = !isAgent && m.author.id ? dir.memberById.get(m.author.id) : undefined;
                const authorName =
                  (isAgent ? agent?.name : m.author.id === me.user.id ? t("liveVoice.you") : person?.name) ?? "";
                const actorId = m.author.id ?? "";
                return (
                  <article key={m.id} className="lv-side__msg">
                    <div className="lv-side__msg-head">
                      {actorId ? (
                        <ActorAvatar
                          actor={{ type: isAgent ? "agent" : "person", id: actorId }}
                          name={authorName}
                          size="xs"
                        />
                      ) : (
                        <Avatar name={authorName} size="xs" />
                      )}
                      <span className="lv-side__msg-name">{authorName}</span>
                      <time className="lv-side__msg-time">{formatTime(i18n.language, m.createdAt)}</time>
                    </div>
                    <div className="lv-side__msg-body">
                      <MessageBody body={m.body} />
                    </div>
                  </article>
                );
              })
            )}
            {activeRuns.map((run) => {
              const agent = dir.anyAgent(run.agentId);
              if (!agent) return null;
              return (
                <div key={run.runId} className="lv-side__thinking">
                  <AgentAvatar agentId={agent.id} name={agent.name} size="xs" state="writing" running />
                  <span>
                    {agent.name} · {t("liveVoice.room.working")}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="lv-side__composer">
            <Textarea
              value={draft}
              rows={1}
              placeholder={t("liveVoice.room.chatPlaceholder")}
              aria-label={t("liveVoice.room.chatPlaceholder")}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
            />
            <Button
              size="sm"
              variant="primary"
              iconOnly
              icon="send"
              disabled={!draft.trim() || post.isPending}
              aria-label={t("channel.send")}
              onClick={send}
            />
          </div>
        </>
      ) : (
        <div className="lv-side__people">
          {(onInviteAgent || onInvitePeople) && (
            <div className="lv-side__invites">
              {onInviteAgent && (
                <Button size="sm" variant="ghost" icon="agent" onClick={onInviteAgent}>
                  {t("liveVoice.room.inviteAgent")}
                </Button>
              )}
              {onInvitePeople && (
                <Button size="sm" variant="ghost" icon="personAdd" onClick={onInvitePeople}>
                  {t("liveVoice.room.invite")}
                </Button>
              )}
            </div>
          )}
          {people.map((p) => (
            <div key={p.id} className="lv-side__row">
              <Avatar name={p.name} imageUrl={p.image ?? undefined} size="sm" />
              <div className="lv-side__row-text">
                <span className="lv-side__row-name">{p.name}</span>
              </div>
              {p.muted && (
                <span className="lv-side__muted" role="img" aria-label={t("liveVoice.room.muted")}>
                  <MicOffIcon />
                </span>
              )}
            </div>
          ))}
          {agents.map((a) => (
            <div key={a.id} className="lv-side__row">
              <AgentAvatar agentId={a.id} name={a.name} size="sm" running={a.working} />
              <div className="lv-side__row-text">
                <span className="lv-side__row-name">{a.name}</span>
                {a.sharing ? (
                  <span className="lv-side__row-sub">{t("liveVoice.room.screenShared")}</span>
                ) : a.working ? (
                  <span className="lv-side__row-sub">{t("liveVoice.room.working")}</span>
                ) : a.role ? (
                  <span className="lv-side__row-sub">{a.role}</span>
                ) : null}
              </div>
              <span className="lv-side__row-acts">
                {onToggleScreen && (
                  <Button
                    size="sm"
                    variant={a.sharing ? "primary" : "ghost"}
                    iconOnly
                    aria-label={a.sharing ? t("liveVoice.room.hideScreen") : t("liveVoice.room.shareScreen")}
                    title={a.sharing ? t("liveVoice.room.hideScreen") : t("liveVoice.room.shareScreen")}
                    onClick={() => onToggleScreen(a.id, !a.sharing)}
                  >
                    {a.sharing ? <ScreenOffIcon /> : <ScreenShareIcon />}
                  </Button>
                )}
                {a.sharing && onOpenComputer && (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon="external"
                    aria-label={t("liveVoice.room.openComputer")}
                    title={t("liveVoice.room.openComputer")}
                    onClick={() => onOpenComputer(a.id)}
                  />
                )}
                {onGiveWord && (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={a.holder ? "pause" : "mic"}
                    aria-label={a.holder ? t("liveVoice.room.takeWord") : t("liveVoice.room.giveWord")}
                    title={a.holder ? t("liveVoice.room.takeWord") : t("liveVoice.room.giveWord")}
                    onClick={() => onGiveWord(a.id)}
                  />
                )}
                {onRemoveAgent && (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon="close"
                    aria-label={t("liveVoice.room.removeAgent", { name: a.name })}
                    title={t("liveVoice.room.removeAgent", { name: a.name })}
                    onClick={() => onRemoveAgent(a.id)}
                  />
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
