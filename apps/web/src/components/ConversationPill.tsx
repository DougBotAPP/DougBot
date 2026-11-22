import type { ConversationSession, Message } from "@dougbot/client";
import {
  useCurrentSession,
  useMessages,
  usePhoneCallReadiness,
  useReopenSession,
  useRequestPhoneCall,
  useSessionMessages,
  useSessions,
  useStartSession,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { serverBody } from "@dougbot/client/lib/message-body";
import { sessionFresh } from "@dougbot/client/lib/session-fresh";
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Icon,
  Input,
  Menu,
  MenuItem,
  MenuSeparator,
  Textarea,
} from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { useOrg } from "./org-context";

/**
 * The conversation's glass pill at the header's right end (docs/adr/doug-0055-redesign-vidro.md), as in a chat app: the
 * pencil starts a new session (docs/adr/doug-0056-conversation-sessions.md) and "···" holds the earlier sessions and the
 * Doug's phone calls ("Me ligue", "Ligar para alguém"), then whatever the header adds (`more`).
 */
export function ConversationPill({ channelId, more }: { channelId: string; more?: ReactNode }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const start = useStartSession(org.id, channelId);
  const current = useCurrentSession(org.id, channelId);
  const [open, setOpen] = useState<"sessions" | "me" | "other" | null>(null);
  // Empty while nothing was said since it started: the conversation's own messages say so the moment one arrives (the
  // sessions list is read once and kept a while), so the pencil comes back without a reload.
  const loaded = useMessages(org.id, channelId).data;
  const fresh = sessionFresh(current, loaded);
  return (
    <div className="vd-convpill">
      <button
        type="button"
        className="vd-convpill__btn vd-convpill__btn--new"
        aria-label={t("places.session.new")}
        title={t("places.session.new")}
        disabled={start.isPending || fresh}
        onClick={() =>
          start.mutate(undefined, {
            onSuccess: () => {
              toast.show(t("places.session.started"), "info");
              document.querySelector<HTMLTextAreaElement>(".ac-composer textarea")?.focus();
            },
            onError: (e) => toast.show(errorText(t, e), "error"),
          })
        }
      >
        <Icon name="edit" size={18} />
      </button>
      <Menu
        align="end"
        label={t("places.session.more")}
        trigger={
          <button
            type="button"
            className="vd-convpill__btn"
            aria-label={t("places.session.more")}
            title={t("places.session.more")}
          >
            <Icon name="more" size={18} />
          </button>
        }
      >
        <MenuItem icon="clock" onSelect={() => setOpen("sessions")}>
          {t("places.session.earlier")}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon="phone" onSelect={() => setOpen("me")}>
          {t("places.call.me")}
        </MenuItem>
        <MenuItem icon="phone" onSelect={() => setOpen("other")}>
          {t("places.call.other")}
        </MenuItem>
        {more}
      </Menu>
      {open === "sessions" && <SessionsDialog channelId={channelId} onClose={() => setOpen(null)} />}
      {(open === "me" || open === "other") && (
        <PhoneCallDialog target={open} channelId={channelId} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

const when = (iso: string, locale: string) =>
  new Date(iso).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** "Sessões anteriores": each with its title and date; one opens read-only, with "Continuar esta sessão". */
function SessionsDialog({ channelId, onClose }: { channelId: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const sessions = useSessions(org.id, channelId);
  const earlier = (sessions.data ?? []).filter((s) => !s.current);
  const [picked, setPicked] = useState<ConversationSession | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={picked ? (picked.title ?? t("places.session.untitled")) : t("places.session.earlier")}
      closeLabel={t("common.close")}
      width={520}
    >
      {picked ? (
        <SessionView channelId={channelId} session={picked} onBack={() => setPicked(null)} onDone={onClose} />
      ) : (
        <DialogBody>
          {sessions.isLoading ? null : earlier.length === 0 ? (
            <p className="vd-muted">{t("places.session.none")}</p>
          ) : (
            <ul className="vd-sessions">
              {earlier.map((s) => (
                <li key={s.id ?? "first"}>
                  <button type="button" className="vd-sessions__row" onClick={() => setPicked(s)}>
                    <span className="vd-sessions__title">{s.title ?? t("places.session.untitled")}</span>
                    <span className="vd-sessions__meta">
                      {when(s.startedAt, i18n.language)} · {t("places.session.messages", { count: s.messages })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </DialogBody>
      )}
    </Dialog>
  );
}

function SessionView({
  channelId,
  session,
  onBack,
  onDone,
}: {
  channelId: string;
  session: ConversationSession;
  onBack: () => void;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const toast = useToast();
  const messages = useSessionMessages(org.id, channelId, session.id ?? "first");
  const reopen = useReopenSession(org.id, channelId);
  const who = (m: Message) => dir.authorName(m.author);
  return (
    <>
      <DialogBody>
        <ol className="vd-sessionview">
          {(messages.data ?? []).map((m) => (
            <li key={m.id} className="vd-sessionview__msg">
              <b>{who(m)}</b>
              <span>{serverBody(t, m.body, m.meta, i18n.language)}</span>
            </li>
          ))}
        </ol>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onBack}>
          {t("common.back")}
        </Button>
        <Button
          variant="primary"
          loading={reopen.isPending}
          onClick={() =>
            reopen.mutate(session.id, {
              onSuccess: () => {
                toast.show(t("places.session.reopened"), "info");
                onDone();
              },
              onError: (e) => toast.show(errorText(t, e), "error"),
            })
          }
        >
          {t("places.session.continue")}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * "Me ligue" / "Ligar para alguém": the Doug calls, through the workspace's phone rules. My number is asked once and
 * kept; with no line, the setup card (one tap to Settings › Voz for an owner, who to ask for anyone else).
 */
export function PhoneCallDialog({
  target,
  channelId,
  onClose,
}: {
  target: "me" | "other";
  channelId?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const ready = usePhoneCallReadiness(org.id);
  const request = useRequestPhoneCall(org.id);
  const [to, setTo] = useState("");
  const [name, setName] = useState("");
  const [about, setAbout] = useState("");
  const state = ready.data?.state;
  const myNumber = ready.data?.myNumber ?? null;
  const needsNumber = target === "other" || !myNumber;
  const canCall = state === "ready" && (!needsNumber || to.trim()) && (target === "me" || about.trim());
  const call = () =>
    request.mutate(
      {
        target,
        to: needsNumber ? to : null,
        name: target === "other" ? name || null : null,
        about: about || null,
        channelId: channelId ?? null,
      },
      {
        onSuccess: (r) => {
          onClose();
          if (r.channelId !== channelId)
            void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: org.id, channelId: r.channelId } });
        },
      },
    );
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={target === "me" ? t("places.call.me") : t("places.call.other")}
      closeLabel={t("common.close")}
      width={460}
    >
      <DialogBody>
        {state === "no_line" ? (
          <div className="vd-setup vd-card">
            <Icon name="phone" size={20} />
            <div>
              <b>{t("places.call.noLineTitle")}</b>
              <p>{ready.data?.canSetUp ? t("places.call.noLineOwner") : t("places.call.noLineMember")}</p>
            </div>
          </div>
        ) : state === "not_allowed" ? (
          <Alert tone="neutral">{t("places.call.notAllowed")}</Alert>
        ) : (
          <div className="ac-form">
            {target === "me" && myNumber && <p className="vd-muted">{t("places.call.toMine", { number: myNumber })}</p>}
            {needsNumber && (
              <Field
                label={target === "me" ? t("places.call.myNumber") : t("places.call.number")}
                example={target === "me" ? t("places.call.myNumberHint") : "+55 11 99999-8888"}
              >
                <Input
                  type="tel"
                  value={to}
                  autoComplete="tel"
                  placeholder="+55 11 99999-8888"
                  onChange={(e) => setTo(e.target.value)}
                />
              </Field>
            )}
            {target === "other" && (
              <Field label={t("places.call.name")}>
                <Input value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
            )}
            <Field label={target === "me" ? t("places.call.aboutMine") : t("places.call.about")}>
              <Textarea value={about} rows={3} onChange={(e) => setAbout(e.target.value)} />
            </Field>
            {request.error && <Alert tone="danger">{errorText(t, request.error)}</Alert>}
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        {state === "no_line" && ready.data?.canSetUp ? (
          <Button
            variant="primary"
            onClick={() => {
              onClose();
              void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "voice" } });
            }}
          >
            {t("places.call.setUp")}
          </Button>
        ) : (
          state === "ready" && (
            <Button variant="primary" disabled={!canCall} loading={request.isPending} onClick={call}>
              <Icon name="phone" size={16} />
              {t("places.call.go")}
            </Button>
          )
        )}
      </DialogFooter>
    </Dialog>
  );
}
