import {
  addDm,
  inCurrentSession,
  sendHelpers,
  useApi,
  useCurrentSession,
  useDms,
  useMessages,
  usePostMessage,
} from "@dougbot/client";
import { sendFailureText } from "@dougbot/client/lib/errors";
import { previewBody, serverBody } from "@dougbot/client/lib/message-body";
import { isVoiceMeta } from "@dougbot/client/lib/voice";
import { Button, Composer } from "@dougbot/ui";
import { withoutStrayDirectives } from "@dougbot/ui/answer/cards";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageBody } from "@/chat/MessageBody";
import { useDirectory } from "@/hooks/useDirectory";
import { useChannelRealtime } from "@/realtime/context";
import { ErrorState, LoadingConversation } from "../Loading";
import { useOrg } from "../org-context";

interface ChatProps {
  agentId: string;
  draft: { current: string };
}

/** Resolve the viewer's own DM as DmPage does. A handoff's run may belong to another person or group. */
export function ComputerChat({ label, ...props }: ChatProps & { label: string }) {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const dms = useDms(org.id);
  const known = dms.data?.find((d) => d.with.type === "agent" && d.with.id === props.agentId);
  const dm = useQuery({
    queryKey: ["org", org.id, "dm", "agent", props.agentId],
    queryFn: async () => {
      const result = await api.dms.open(org.id, { agentId: props.agentId });
      if (result.dm) addDm(qc, org.id, result.dm);
      return result;
    },
    enabled: !known && dms.isFetched,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const channelId = known?.channelId ?? dm.data?.channelId;
  return (
    <aside className="cmp-chat" aria-label={label}>
      <strong>{label}</strong>
      {channelId ? (
        <Conversation key={channelId} channelId={channelId} {...props} />
      ) : dm.isError ? (
        <ErrorState error={dm.error} onRetry={() => void dm.refetch()} />
      ) : (
        <LoadingConversation count={3} />
      )}
    </aside>
  );
}

function Conversation({ channelId, agentId, draft }: ChatProps & { channelId: string }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const [text, setText] = useState(() => draft.current);
  const change = (next: string) => {
    draft.current = next;
    setText(next);
  };
  useChannelRealtime(org.id, channelId, true);
  const messages = useMessages(org.id, channelId);
  const session = useCurrentSession(org.id, channelId);
  const post = usePostMessage(org.id, channelId, { me: me.user, mentioned: () => [agentId] });
  const { send, retry } = sendHelpers(post);
  const rows = messages.data?.filter((m) => !m.threadId && inCurrentSession(m, session));
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const last = rows?.at(-1);
  useLayoutEffect(() => {
    const el = log.current;
    if (el && (following.current || last?.local === "pending")) el.scrollTop = el.scrollHeight;
  }, [last]);
  if (messages.isError) return <ErrorState error={messages.error} onRetry={() => void messages.refetch()} />;
  if (!rows) return <LoadingConversation count={3} />;
  return (
    <>
      <div
        className="cmp-chat__log"
        ref={log}
        role="log"
        aria-label={t("channel.messages")}
        onScroll={({ currentTarget: el }) => {
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {!rows.length && <span>{t("dm.emptyAgent")}</span>}
        {rows.map((m) => {
          const mine = m.author.type === "person" && m.author.id === me.user.id;
          const words = serverBody(t, m.body, m.meta, i18n.language);
          const body = m.author.type === "agent" ? withoutStrayDirectives(words) : words;
          const preview = !body || isVoiceMeta(m.meta) ? previewBody(t, body, m.meta ?? null) : null;
          if (!body && !preview) return null;
          return (
            <div key={m.id} className="cmp-chat__row" data-mine={mine || undefined}>
              {!mine && m.author.id !== agentId && <b>{dir.authorName(m.author)}</b>}
              {preview ?? <MessageBody body={body} />}
              {m.local === "failed" && (
                <div role="alert">
                  {sendFailureText(t, m.sendFailure, i18n.language)}
                  <Button size="sm" variant="ghost" onClick={() => retry(m)}>
                    {t("channel.retrySend")}
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <Composer
        value={text}
        onChange={change}
        label={t("channel.composerDm")}
        placeholder={t("channel.composerDm")}
        sendLabel={t("channel.send")}
        onSend={(text) => {
          following.current = true;
          send(text);
          change("");
        }}
      />
    </>
  );
}
