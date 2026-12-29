import type { Agent, MailAccount } from "@dougbot/client";
import { agentsUsing } from "@dougbot/client/lib/connected";
import { relativeTime } from "@dougbot/client/lib/format";
import { AvatarStack, Button, Chip, FoldRow } from "@dougbot/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";

/** Faces on the line: the count after them says how many there are. */
const MAX_FACES = 5;

/**
 * Settings → Conectores: one connected thing (a service, an MCP server, a mailbox, a database) as one line: its tile,
 * its name, its state's pill and who uses it. The line opens to `details` (the account, when, how many tools) and
 * `actions`. Whatever needs the person is a pill on the line, never only inside.
 */
export function ConnectedRow({
  icon,
  name,
  chips,
  meta,
  using,
  total,
  details,
  actions,
}: {
  icon: ReactNode;
  name: string;
  chips: ReactNode;
  /** A line under the name at the row's full width (whose personal connection it is). */
  meta?: ReactNode;
  using: Agent[];
  total: number;
  /** One muted line each, always in the same order. */
  details: ReactNode[];
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <FoldRow
      className="connected-row"
      face={icon}
      title={
        <span className="list-title">
          <span>{name}</span>
          {chips}
        </span>
      }
      body={meta && <MetaLine>{meta}</MetaLine>}
      end={
        <span className="connected-row__who small muted">
          {using.length > 0 && (
            <AvatarStack>
              {using.slice(0, MAX_FACES).map((a) => (
                <AgentAvatar key={a.id} agentId={a.id} name={a.name} size="xs" />
              ))}
            </AvatarStack>
          )}
          {using.length > 0 ? t("connectors.usedBy", { count: using.length, total }) : t("connectors.usedByNone")}
        </span>
      }
    >
      {details.map(
        (line, i) =>
          line && (
            // biome-ignore lint/suspicious/noArrayIndexKey: a line's place is what it is
            <span key={i} className="connected-row__text small muted">
              {line}
            </span>
          ),
      )}
      {actions && <div className="ac-acts">{actions}</div>}
    </FoldRow>
  );
}

function MetaLine({ children }: { children: ReactNode }) {
  return <span className="ac-mediarow__meta connected-row__meta ac-iconline">{children}</span>;
}

export interface AccountControls {
  agents: Agent[];
  admin: boolean;
  onTools: () => void;
  onWho: () => void;
  onReconnect: () => void;
  onDisconnect: () => void;
}

/** Mail and database accounts use the same status, details and order of actions. */
export function AccountRow({
  agents,
  admin,
  onTools,
  onWho,
  onReconnect,
  onDisconnect,
  icon,
  title,
  name,
  account,
  details,
  chip,
  children,
}: AccountControls & {
  icon: ReactNode;
  title: string;
  name: string;
  account: Pick<MailAccount, "status" | "createdAt"> & { agents: { agentId: string }[] };
  details: string[];
  chip?: ReactNode;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const reconnect = account.status === "needs_reconnect";
  const active = account.status === "active";
  return (
    <ConnectedRow
      icon={icon}
      name={title}
      chips={
        <>
          <Chip icon={active ? "check" : reconnect ? "alert" : "waiting"} tone={active ? "done" : "waiting"}>
            {t(`mail.status.${account.status}`)}
          </Chip>
          {chip}
        </>
      }
      using={agentsUsing(agents, account.agents)}
      total={agents.length}
      details={[[...details, relativeTime(t, i18n.language, account.createdAt)].join(" · ")]}
      actions={
        admin && (
          <>
            {reconnect && (
              <Button size="sm" variant="primary" aria-label={t("mail.reconnectName", { name })} onClick={onReconnect}>
                {t("mail.reconnect")}
              </Button>
            )}
            <Button variant="link" aria-label={t("connectors.whoName", { name })} onClick={onWho}>
              {t("connectors.who")}
            </Button>
            <Button variant="link" aria-label={t("connectors.toolsName", { name })} onClick={onTools}>
              {t("connectors.tools")}
            </Button>
            {children}
            <Button variant="link" aria-label={t("connectors.disconnectName", { name })} onClick={onDisconnect}>
              {t("connectors.disconnect")}
            </Button>
          </>
        )
      }
    />
  );
}
