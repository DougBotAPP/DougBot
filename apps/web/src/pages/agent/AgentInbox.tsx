import type { AgentInboxItem } from "@dougbot/client";
import {
  ApiError,
  useAgentInbox,
  useAgentInboxAction,
  useAgentInboxMessage,
  useAgentInboxMessages,
  useApi,
} from "@dougbot/client";
import { managesAgent } from "@dougbot/client/lib/audience";
import {
  Alert,
  Button,
  Chip,
  CountChip,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Field,
  Icon,
  Input,
  List,
  ListRow,
  SearchInput,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { useAgentEdit } from "./context";
import { Cell } from "./Work";
import "./agent-inbox.css";

/**
 * The fact sheet's "E-mail" row, under the computer's (docs/adr/doug-0134-agent-mailbox.md): the agent's own address
 * on this server's mail domain and what is unread; it opens the mailbox (the address, the routine that wakes the agent
 * on each message, what arrived) or, with none yet, the address to create. Only who manages the agent, and only on a
 * server with `AGENT_MAIL_DOMAIN`.
 */
export function MailNow() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { agent } = useAgentEdit();
  const manages = managesAgent(agent);
  const inbox = useAgentInbox(org.id, agent.id, manages);
  const [open, setOpen] = useState(false);
  if (!manages || !inbox.data?.available) return null;
  const box = inbox.data.mailbox;
  const title = t("mail.inbox.title");
  return (
    <>
      <Cell
        row
        icon={<Icon name="mail" size={16} />}
        label={t("agentPage.ficha.mail")}
        value={box ? box.address : t("mail.inbox.noAddress")}
        muted={!box}
        more={box && box.unread > 0 ? t("mail.inbox.unread", { count: box.unread }) : null}
        open={open}
        openLabel={title}
        onOpen={() => setOpen(true)}
      />
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={t("mail.inbox.hint")}
        closeLabel={t("common.close")}
        width={560}
      >
        <DialogBody className="agent-inbox">
          {box ? (
            <Mailbox address={box.address} unread={box.unread} routine={box.routine} sends={inbox.data.sends} />
          ) : (
            <NewAddress domain={inbox.data.domain ?? ""} suggested={inbox.data.suggested ?? ""} />
          )}
        </DialogBody>
        <DialogFooter>
          <Button onClick={() => setOpen(false)}>{t("common.close")}</Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

function NewAddress({ domain, suggested }: { domain: string; suggested: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { agent } = useAgentEdit();
  const { create } = useAgentInboxAction(org.id, agent.id);
  const [local, setLocal] = useState(suggested.split("@")[0] ?? "");
  const [error, setError] = useState<string | undefined>();
  const clean = local.trim().toLowerCase();
  const submit = () => {
    setError(undefined);
    create.mutate(
      {
        local: clean || null,
        routine: { name: t("mail.inbox.routine.name"), prompt: t("mail.inbox.routine.prompt") },
      },
      {
        onError: (e) => {
          const code = e instanceof ApiError ? e.code : "";
          setError(
            code === "agent_mail.address_taken"
              ? t("mail.inbox.taken")
              : code === "agent_mail.invalid_address" || code === "invalid_request"
                ? t("mail.inbox.invalid")
                : t("mail.inbox.createFailed"),
          );
        },
      },
    );
  };
  return (
    <form
      className="agent-inbox__new"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Field label={t("mail.inbox.address")} id="agent-inbox-local" example={`${clean || "…"}@${domain}`} error={error}>
        <Input
          value={local}
          maxLength={64}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setLocal(e.target.value.replace(/\s+/g, ""));
            setError(undefined);
          }}
        />
      </Field>
      <div className="ac-acts">
        <Button type="submit" variant="primary" disabled={create.isPending}>
          {create.isPending ? t("mail.inbox.creating") : t("mail.inbox.create")}
        </Button>
      </div>
    </form>
  );
}

function Mailbox({
  address,
  unread,
  routine,
  sends,
}: {
  address: string;
  unread: number;
  routine: { id: string; active: boolean } | null;
  sends: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const { agent } = useAgentEdit();
  const toast = useToast();
  const actions = useAgentInboxAction(org.id, agent.id);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const messages = useAgentInboxMessages(org.id, agent.id, { q: q.trim() || undefined });
  const list = messages.data ?? [];
  const when = (iso: string) =>
    new Date(iso).toLocaleString(i18n.language, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const copy = () =>
    void navigator.clipboard.writeText(address).then(
      () => toast.show(t("mail.inbox.copied")),
      () => {},
    );
  return (
    <>
      <div className="agent-inbox__address ac-actline">
        <span className="agent-inbox__addr">{address}</span>
        <span className="ac-acts">
          {unread > 0 && <CountChip aria-label={t("mail.inbox.unread", { count: unread })}>{unread}</CountChip>}
          <Button size="sm" variant="ghost" icon="copy" iconOnly aria-label={t("mail.inbox.copy")} onClick={copy} />
        </span>
      </div>
      <div className="agent-inbox__routine ac-actline">
        {routine?.active ? (
          <Chip icon="check" tone="done">
            {t("mail.inbox.routineOn")}
          </Chip>
        ) : (
          <Chip icon="waiting" tone="waiting">
            {routine ? t("mail.inbox.routinePaused") : t("mail.inbox.routineNone")}
          </Chip>
        )}
        <span className="ac-acts">
          {routine ? (
            <Link
              className="ac-link"
              to="/org/$orgId/routines"
              params={{ orgId: org.id }}
              search={{ open: routine.id }}
            >
              {t("mail.inbox.seeRoutine")}
            </Link>
          ) : (
            <Button
              size="sm"
              disabled={actions.restoreRoutine.isPending}
              onClick={() =>
                actions.restoreRoutine.mutate({
                  name: t("mail.inbox.routine.name"),
                  prompt: t("mail.inbox.routine.prompt"),
                })
              }
            >
              {t("mail.inbox.routineMake")}
            </Button>
          )}
        </span>
      </div>
      {!sends && (
        <Alert tone="neutral" icon="info">
          {t("mail.inbox.noSend")}
        </Alert>
      )}
      {(list.length > 0 || q) && (
        <SearchInput
          size="sm"
          value={q}
          maxLength={200}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("mail.inbox.search")}
          aria-label={t("mail.inbox.search")}
        />
      )}
      {list.length === 0 ? (
        messages.isSuccess && <EmptyState size="inline" icon="mail" title={t("mail.inbox.empty")} />
      ) : (
        <List className="agent-inbox__list" aria-label={t("mail.inbox.folder.inbox")}>
          {list.map((m: AgentInboxItem) => (
            <ListRow
              key={m.id}
              className={m.unread ? "agent-inbox__row agent-inbox__row--unread" : "agent-inbox__row"}
              title={m.subject || t("mail.inbox.noSubject")}
              meta={`${m.from?.name || m.from?.address || ""} · ${when(m.date)}`}
              trailing={m.attachments.length > 0 ? <Icon name="attach" /> : undefined}
              onClick={() => setOpen(m.id)}
            />
          ))}
        </List>
      )}
      <div className="ac-acts agent-inbox__foot">
        <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemoving(true)}>
          {t("mail.inbox.remove")}
        </Button>
      </div>
      <MessageDialog messageId={open} onClose={() => setOpen(null)} when={when} />
      <Dialog
        open={removing}
        onOpenChange={setRemoving}
        width={440}
        title={t("mail.inbox.removeTitle", { address })}
        description={t("mail.inbox.removeText")}
        closeLabel={t("common.close")}
      >
        <DialogFooter>
          <Button onClick={() => setRemoving(false)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            disabled={actions.remove.isPending}
            onClick={() =>
              actions.remove.mutate(undefined, {
                onSuccess: () => {
                  setRemoving(false);
                  toast.show(t("mail.inbox.removed"));
                },
              })
            }
          >
            {t("mail.inbox.remove")}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

function MessageDialog({
  messageId,
  onClose,
  when,
}: {
  messageId: string | null;
  onClose: () => void;
  when: (iso: string) => string;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const { agent } = useAgentEdit();
  const message = useAgentInboxMessage(org.id, agent.id, messageId);
  const m = message.data;
  const who = (a: { name?: string; address: string }) => (a.name ? `${a.name} <${a.address}>` : a.address);
  return (
    <Dialog
      open={Boolean(messageId)}
      onOpenChange={(o) => !o && onClose()}
      title={m ? m.subject || t("mail.inbox.noSubject") : "…"}
      subtitle={m ? when(m.date) : undefined}
      closeLabel={t("common.close")}
    >
      {m && (
        <DialogBody className="agent-inbox__message">
          <dl className="agent-inbox__people">
            <dt>{t("mail.inbox.from")}</dt>
            <dd>{m.from ? who(m.from) : ""}</dd>
            <dt>{t("mail.inbox.to")}</dt>
            <dd>{m.to.map(who).join(", ")}</dd>
          </dl>
          <div className="agent-inbox__text">{m.text}</div>
          {m.attachments.length > 0 && (
            <ul className="agent-inbox__files" aria-label={t("mail.inbox.attachments")}>
              {m.attachments.map((a) => (
                <li key={a.index}>
                  <a
                    className="ac-link ac-iconline"
                    href={api.mail.inboxAttachmentUrl(org.id, agent.id, m.id, a.index)}
                    download={a.filename}
                  >
                    <Icon name="download" />
                    {a.filename}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </DialogBody>
      )}
    </Dialog>
  );
}
