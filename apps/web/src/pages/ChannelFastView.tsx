import type { Message } from "@dougbot/client";
import { keys, useApi } from "@dougbot/client/boot";
import { useAllAgents, useChannels, useFastMessages, useFormerAgents, useMembers } from "@dougbot/client/core-queries";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, codeAndBold, cx, Icon } from "@dougbot/ui/boot";
import { useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadingConversation } from "@/components/LoadingPrimitives";
import { NavBack } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { ChannelPhoto } from "@/components/ProfilePhotoView";
import { useComposerDraft } from "@/hooks/useComposerDraft";
import { onBootCoverRemoved } from "@/lib/boot-cover";

const FAST_MESSAGE_LIMIT = 8;

function needsFullMessage(m: Message): boolean {
  if (m.meta && Object.keys(m.meta).length > 0) return true;
  if (m.longWork || m.liveRef) return true;
  if ((m.actions?.length ?? 0) > 0 || (m.reactions?.length ?? 0) > 0) return true;
  return (m.body ?? "").includes("```");
}

/**
 * Lightweight first-paint shell for a channel route: draws header, latest plain messages, and draft-backed composer
 * without pulling `ChannelPage`, Markdown AST highlighters, or EmojiPicker into the initial route graph.
 */
export function ChannelFastView({ channelId, onUpgrade }: { channelId: string; onUpgrade: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const channels = useChannels(org.id);
  const messages = useFastMessages(org.id, channelId);
  const members = useMembers(org.id);
  const allAgents = useAllAgents(org.id);

  const channel = useMemo(() => channels.data?.find((c) => c.id === channelId), [channels.data, channelId]);
  const memberNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of members.data ?? []) map.set(m.userId, m.name);
    return map;
  }, [members.data]);
  const activeAgentNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of allAgents.data ?? []) map.set(a.id, shownName(a.name));
    return map;
  }, [allAgents.data]);

  const visible = useMemo(() => {
    const list = messages.data ?? [];
    const topLevel = list.filter((m) => !m.threadId || m.threadId === m.id);
    return topLevel.slice(-FAST_MESSAGE_LIMIT);
  }, [messages.data]);

  const needsFormerAgents = useMemo(
    () =>
      visible.some(
        (m) => m.author.type === "agent" && typeof m.author.id === "string" && !activeAgentNames.has(m.author.id),
      ),
    [visible, activeAgentNames],
  );
  const formerAgents = useFormerAgents(org.id, needsFormerAgents);
  const agentNames = useMemo(() => {
    if (!formerAgents.data?.length) return activeAgentNames;
    const map = new Map<string, string>();
    for (const a of formerAgents.data) map.set(a.id, shownName(a.name));
    for (const [id, name] of activeAgentNames) map.set(id, name);
    return map;
  }, [activeAgentNames, formerAgents.data]);

  const requiresFull = useMemo(() => visible.some(needsFullMessage), [visible]);
  useEffect(() => {
    if (requiresFull) onUpgrade();
  }, [requiresFull, onUpgrade]);

  useEffect(() => {
    const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
    if (inTest) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const kick = () => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(() => onUpgrade(), { timeout: 2000 });
      } else {
        onUpgrade();
      }
    };
    const off = onBootCoverRemoved(() => {
      timer = setTimeout(kick, 5500);
    });
    const fallback = setTimeout(kick, 12000);
    return () => {
      off();
      if (timer !== null) clearTimeout(timer);
      clearTimeout(fallback);
    };
  }, [onUpgrade]);

  const scrollerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (visible.length === 0) return;
    const raf = requestAnimationFrame(() => {
      const el = scrollerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [visible.length]);

  const [draft, setDraft] = useComposerDraft(me.user.id, channelId);
  const [sending, setSending] = useState(false);

  const submit = useCallback(() => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    void api.chat
      .post(org.id, channelId, { body: text })
      .then(() => {
        setDraft("");
        void qc.invalidateQueries({ queryKey: keys.messages(org.id, channelId) });
      })
      .catch(() => {})
      .finally(() => {
        setSending(false);
        onUpgrade();
      });
  }, [api.chat, channelId, draft, onUpgrade, org.id, qc, sending, setDraft]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const title = channel ? channelTitle(channel) : "";
  const placeholder = title ? t("places.composer.channel", { name: title }) : t("channel.composerPlaceholder");
  const label = channel ? t("channel.composerLabel", { channel: `#${channel.name}` }) : placeholder;
  const ready = draft.trim().length > 0 && !sending;

  return (
    <main className="shell__main shell__main--chat">
      <header className="channel__header">
        <NavBack />
        <div className="ac-actline channel__line">
          <div className="channel__head-text">
            <h1 className="channel__title">
              {channel?.icon ? (
                <ChannelPhoto icon={channel.icon} size={20} className="channel__title-photo" />
              ) : (
                <Icon name="channel" className="channel__title-hash" />
              )}
              <span>{title}</span>
            </h1>
            {channel?.topic && (
              <span className="channel__topic">
                <span>{channel.topic}</span>
              </span>
            )}
          </div>
        </div>
      </header>
      <div className="channel__body">
        <div className="channel__col">
          <section
            ref={scrollerRef}
            className="channel__messages"
            data-look="bubbles"
            aria-label={t("channel.messages")}
            onWheel={onUpgrade}
            onTouchStart={onUpgrade}
          >
            <div className="channel__spacer" aria-hidden="true" />
            {messages.isLoading && !messages.data && <LoadingConversation />}
            {visible.map((m) => {
              const isAgent = m.author.type === "agent";
              const isOwn = m.author.type === "person" && m.author.id === me.user.id;
              const authorName = isAgent
                ? (agentNames.get(m.author.id ?? "") ?? "")
                : (memberNames.get(m.author.id ?? "") ?? (isOwn ? me.user.name : ""));
              return (
                <article key={m.id} className={cx("ac-msg", isAgent && "ac-msg--agent", isOwn && "ac-msg--own")}>
                  <div className="ac-msg__body">
                    {!isOwn && authorName && (
                      <div className="ac-msg__head">
                        <span className="ac-msg__author">{authorName}</span>
                      </div>
                    )}
                    <div className="ac-msg__text">{codeAndBold(m.body)}</div>
                  </div>
                </article>
              );
            })}
          </section>
          <div className="channel__composer">
            <div className="vd-comp">
              <div className="ac-composer">
                <div className="ac-composer__box">
                  <div className="ac-composer__row">
                    <div className="ac-composer__text">
                      <textarea
                        className="ac-composer__input"
                        rows={1}
                        value={draft}
                        aria-label={label}
                        placeholder={placeholder}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={handleKeyDown}
                      />
                    </div>
                    <div className="ac-composer__tools">
                      <Button
                        variant="primary"
                        size="sm"
                        iconOnly
                        icon="send"
                        className="ac-composer__send"
                        data-ready={ready ? "" : undefined}
                        aria-label={t("channel.send")}
                        disabled={!ready}
                        onClick={submit}
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
