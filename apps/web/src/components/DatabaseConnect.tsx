import type { DatabaseConnectError, DatabaseConnection, DatabasePolicy, DatabaseProvider } from "@dougbot/client";
import { keys, useAgentDatabases, useAgents, useDatabaseAction, useServerDatabases } from "@dougbot/client";
import type { Level } from "@dougbot/client/lib/access-levels";
import {
  activeGrantCount,
  DATABASE_PROVIDER_URLS,
  DATABASE_PROVIDERS,
  databaseErrorOf,
  databaseNameOf,
  databaseOffActions,
  databaseReviewTools,
  defaultDatabasePolicy,
  isDatabaseUrl,
  POSTGRES_MARK,
  readOnlyRoleSql,
  widensDatabaseScope,
} from "@dougbot/client/lib/databases";
import {
  Alert,
  Button,
  CheckboxPill,
  Chip,
  codeAndBold,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Icon,
  Input,
  Locked,
  Segmented,
  Select,
  useUnsavedInDialog,
} from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { type AccountControls, AccountRow } from "@/components/ConnectedRow";
import {
  AccountFlow,
  AccountTools,
  type AgentRulesProps,
  AgentRulesStep,
  DisconnectDialog,
  GrantStep,
  ReconnectDialog,
  type RulesProps,
  useGrantDraft,
  type WhoProps,
} from "@/components/ConnectorSteps";
import { DatabaseRulesPanel } from "@/components/DatabaseRules";
import { LoadingList, useStepText } from "@/components/Loading";
import { CommandBlock } from "@/components/machine-bits";
import { useOrg } from "@/components/org-context";
import { useEdited } from "@/hooks/useEdited";
import { useToast } from "@/lib/toast";

/**
 * People's Postgres databases for agents (ADR 0039), in the connectors' own
 * shapes: a catalog card, the same connect flow as email (conectar → o que
 * faz → quem pode usar → regras), a connected row, "Reconectar" and
 * "Desconectar". Agents only read.
 */

/** Read-only for now: "Sem acesso" or "Ler". */
const DB_LEVELS: Level[] = ["none", "read"];

export function DatabaseIcon({ size = "md" }: { size?: "md" | "lg" }) {
  return (
    <span
      className={`connector-icon${size === "lg" ? " connector-icon--lg" : ""} connector-icon--brand`}
      aria-hidden="true"
    >
      <img className="connector-icon__img" src={POSTGRES_MARK} alt="" />
    </span>
  );
}

export type DatabaseFlowState =
  | { step: 0 }
  | { step: 1 | 2; connection: DatabaseConnection }
  | { step: 3; connection: DatabaseConnection; agentIds: string[] };

/** The connect flow for a database: the same dialog, steps and footer as the other connectors. */
export function DatabaseConnectFlow({
  flow,
  onChange,
  onClose,
}: {
  flow: DatabaseFlowState | null;
  onChange: (flow: DatabaseFlowState) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  if (!flow) return null;
  const name = flow.step === 0 ? t("database.name") : flow.connection.label;
  return (
    <AccountFlow step={flow.step} name={name} onClose={onClose} kind="database" tile={<DatabaseIcon size="lg" />}>
      {flow.step === 0 && (
        <ConnectStep onConnected={(connection) => onChange({ step: 1, connection })} onClose={onClose} />
      )}
      {flow.step === 1 && (
        <ActionsStep
          connection={flow.connection}
          onNext={() => onChange({ step: 2, connection: flow.connection })}
          onClose={onClose}
        />
      )}
      {flow.step === 2 && (
        <WhoStep
          key={flow.connection.id}
          connection={flow.connection}
          onBack={() => onChange({ step: 1, connection: flow.connection })}
          onRules={(agentIds) => onChange({ step: 3, connection: flow.connection, agentIds })}
          onClose={onClose}
        />
      )}
      {flow.step === 3 && (
        <RulesStep
          connection={flow.connection}
          agentIds={flow.agentIds}
          onBack={() => onChange({ step: 2, connection: flow.connection })}
          onClose={onClose}
        />
      )}
    </AccountFlow>
  );
}

/** "Como criar um usuário só de leitura?": where the address is, three steps, the SQL to paste and the provider's page. */
export function ReadOnlyUserHelp({
  provider,
  database,
  wholeServer,
}: {
  provider: DatabaseProvider;
  database: string;
  wholeServer?: boolean;
}) {
  const { t } = useTranslation();
  const url = DATABASE_PROVIDER_URLS[provider];
  return (
    <div className="mail-howto">
      <b>{t("database.howTitle")}</b>
      <span className="small muted">{t("database.howText")}</span>
      <ol className="mail-howto__steps small">
        {(["1", "2", "3"] as const).map((n) => (
          <li key={n}>{codeAndBold(t(`database.how.${provider}.${n}`))}</li>
        ))}
      </ol>
      <CommandBlock command={readOnlyRoleSql(database || "postgres", { wholeServer })} />
      {wholeServer && <span className="small muted">{t("database.howAll")}</span>}
      {url && (
        <a className="ac-link small mail-howto__link" href={url} target="_blank" rel="noreferrer noopener">
          <Icon name="external" size={14} />
          {t("database.openPage", { name: t(`database.provider.${provider}`) })}
        </a>
      )}
    </div>
  );
}

/**
 * Step 1: where the database lives, a name and its address (or the fields
 * under "Avançado"), with how to make a read-only user; "Conectar" tests it
 * (server reachable and public, secure connection, login, what the user can do).
 */
function ConnectStep({
  onConnected,
  onClose,
}: {
  onConnected: (connection: DatabaseConnection) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { connect } = useDatabaseAction(org.id);
  const [provider, setProvider] = useState<DatabaseProvider>("supabase");
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("5432");
  const [database, setDatabase] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [sslmode, setSslmode] = useState<"require" | "disable">("require");
  /** "Quais bancos"; null = follows whether a database name was given. */
  const [scope, setScope] = useState<"one" | "all" | null>(null);
  const [prefix, setPrefix] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<DatabaseConnectError | null>(null);
  useUnsavedInDialog(useEdited(true, [label, url, host, port, database, username, password, prefix]));
  const fields = host.trim() !== "" && username.trim() !== "" && password !== "";
  const urlError = touched && !fields && !isDatabaseUrl(url) ? t("database.urlInvalid") : undefined;
  const dbName = database.trim() || databaseNameOf(url);
  const whole = (scope ?? (dbName ? "one" : "all")) === "all";
  const testing = useStepText(connect.isPending, [
    t("database.testing.reach"),
    ...(whole ? [t("database.testing.databases")] : []),
    t("database.testing.tables"),
    t("connectFlow.almost"),
  ]);

  const submit = () => {
    setTouched(true);
    setError(null);
    if (!fields && !isDatabaseUrl(url)) return;
    const n = Number.parseInt(port, 10);
    connect.mutate(
      {
        provider,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(host.trim() ? { host: host.trim() } : {}),
        ...(host.trim() && Number.isFinite(n) && n > 0 && n < 65536 ? { port: n } : {}),
        ...(database.trim() ? { database: database.trim() } : {}),
        ...(username.trim() ? { username: username.trim() } : {}),
        ...(password ? { password } : {}),
        ...(sslmode === "disable" ? { sslmode } : {}),
        ...(whole ? { wholeServer: true, ...(prefix.trim() ? { databasePrefix: prefix.trim() } : {}) } : {}),
      },
      {
        onSuccess: (connection) => {
          toast.show(
            connection.wholeServer && connection.databaseCount !== null
              ? t("database.connectedToastAll", { name: connection.label, count: connection.databaseCount })
              : t("database.connectedToast", { name: connection.label }),
          );
          onConnected(connection);
        },
        onError: (e) => setError(databaseErrorOf(e)),
      },
    );
  };

  return (
    <form
      style={{ display: "contents" }}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Locked when={connect.isPending}>
        <DialogBody className="cflow__body">
          <p className="muted cflow__text">{t("database.connectText")}</p>
          <Field label={t("database.providerLabel")} id="db-provider">
            <Select
              value={provider}
              onValueChange={(v) => setProvider(v as DatabaseProvider)}
              options={DATABASE_PROVIDERS.map((p) => ({ value: p, label: t(`database.provider.${p}`) }))}
            />
          </Field>
          <Field
            label={t("connectFlow.name")}
            id="db-label"
            hint={{ name: t("common.about", { label: t("connectFlow.name") }), text: t("database.nameHelp") }}
          >
            <Input
              value={label}
              placeholder={t("database.namePlaceholder")}
              onChange={(e) => setLabel(e.target.value)}
            />
          </Field>
          <Field label={t("database.url")} id="db-url" example={t("database.urlHelp")} error={urlError}>
            <Input
              autoComplete="off"
              data-1p-ignore
              data-lpignore="true"
              spellCheck={false}
              value={url}
              placeholder={t("database.urlPlaceholder")}
              onChange={(e) => {
                setUrl(e.target.value);
                setError(null);
              }}
            />
          </Field>
          <ScopeFields
            whole={whole}
            prefix={prefix}
            onScope={(v) => {
              setScope(v);
              setError(null);
            }}
            onPrefix={setPrefix}
          />
          <ReadOnlyUserHelp provider={provider} database={dbName} wholeServer={whole} />
          <p className="small muted mail-hint">
            <Icon name="info" size={14} />
            <span>{t("database.dedicated")}</span>
          </p>
          <details
            className="cflow__more"
            open={advanced}
            onToggle={(e) => setAdvanced((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>{t("mail.advanced")}</summary>
            <div className="cflow__key">
              <p className="small muted">{t("database.advancedText")}</p>
              <div className="mail-host">
                <Field label={t("database.host")} id="db-host">
                  <Input autoComplete="off" value={host} onChange={(e) => setHost(e.target.value)} />
                </Field>
                <Field label={t("mail.port")} id="db-port">
                  <Input inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} />
                </Field>
              </div>
              <Field
                label={t("database.database")}
                id="db-database"
                hint={
                  whole
                    ? {
                        name: t("common.about", { label: t("database.database") }),
                        text: t("database.databaseOptional"),
                      }
                    : undefined
                }
              >
                <Input autoComplete="off" value={database} onChange={(e) => setDatabase(e.target.value)} />
              </Field>
              <Field label={t("mail.username")} id="db-username">
                <Input autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
              </Field>
              <Field
                label={t("database.password")}
                id="db-password"
                hint={{ name: t("common.about", { label: t("database.password") }), text: t("mail.passwordHelp") }}
              >
                <Input
                  type="password"
                  // "new-password": the browser must not fill a saved login into this form (it put the
                  // person's email in the address field).
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
              <Field
                label={t("database.ssl")}
                id="db-ssl"
                example={sslmode === "disable" ? t("database.sslOffHelp") : undefined}
              >
                <Select
                  value={sslmode}
                  onValueChange={(v) => setSslmode(v === "disable" ? "disable" : "require")}
                  options={[
                    { value: "require", label: t("database.sslRequire") },
                    { value: "disable", label: t("database.sslDisable") },
                  ]}
                />
              </Field>
            </div>
          </details>
          {error && <Alert>{codeAndBold(t(`database.error.${error}`))}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter bar note={testing ?? t("connectFlow.nothingYet")}>
        <Button type="button" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={connect.isPending} loading={connect.isPending}>
          {t("common.connect")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** "Quais bancos" and, for every database, "Só os que começam com". */
function ScopeFields({
  whole,
  prefix,
  onScope,
  onPrefix,
}: {
  whole: boolean;
  prefix: string;
  onScope: (scope: "one" | "all") => void;
  onPrefix: (prefix: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Field
        label={t("database.scope")}
        group
        hint={
          whole
            ? { name: t("common.about", { label: t("database.scope") }), text: t("database.scopeAllHelp") }
            : undefined
        }
      >
        <Segmented
          label={t("database.scope")}
          value={whole ? "all" : "one"}
          onValueChange={onScope}
          options={[
            { value: "one", label: t("database.scopeOne") },
            { value: "all", label: t("database.scopeAll") },
          ]}
        />
      </Field>
      {whole && (
        <Field
          label={t("database.prefix")}
          id="db-prefix"
          hint={{ name: t("common.about", { label: t("database.prefix") }), text: t("database.prefixHelp") }}
        >
          <Input
            autoComplete="off"
            spellCheck={false}
            maxLength={63}
            value={prefix}
            placeholder={t("database.prefixPlaceholder")}
            onChange={(e) => onPrefix(e.target.value)}
          />
        </Field>
      )}
    </>
  );
}

/** Step 2: which of the database's tools agents get, in the standard tool review (Consulta · Desligada). */
function ActionsStep({
  connection,
  onNext,
  onClose,
}: {
  connection: DatabaseConnection;
  onNext: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { update } = useDatabaseAction(org.id);
  const tools = databaseReviewTools(t, connection);
  return (
    <AccountTools
      name={connection.label}
      tools={tools}
      pending={update.isPending}
      error={update.isError && t("mail.actionsError")}
      onClose={onClose}
      onNext={(levels) => {
        const off = databaseOffActions(tools, levels);
        if (off.length === connection.offActions.length && off.every((a) => connection.offActions.includes(a)))
          return onNext();
        update.mutate({ connectionId: connection.id, offActions: off }, { onSuccess: onNext });
      }}
    >
      {connection.canWrite && <Alert tone="neutral">{t("database.canWrite")}</Alert>}
      <p className="muted cflow__text">{t("database.toolsLead", { name: connection.label })}</p>
    </AccountTools>
  );
}

/** Step 3: "Sem acesso" or "Ler" per agent; each keeps its rules for this database. Then the rules. */
function WhoStep({ connection, onRules, onBack, onClose }: WhoProps & { connection: DatabaseConnection }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const ids = new Set(connection.agents.map((a) => a.agentId));
  const current = (id: string): Level => (ids.has(id) ? "read" : "none");
  const draft = useGrantDraft(current);

  return (
    <GrantStep
      draft={draft}
      levels={DB_LEVELS}
      label={connection.label}
      queryKey={keys.databases(org.id)}
      saveLevel={async (id, level) => {
        // Only change access, preserving any rules saved for this database.
        const saved = (await api.databases.agent(org.id, id)).find((d) => d.connectionId === connection.id);
        return api.databases.setAgent(org.id, id, connection.id, {
          level: level === "none" ? "none" : "read",
          policy: saved?.policy ?? defaultDatabasePolicy(connection),
        });
      }}
      onSaved={(ids) => (ids.length ? onRules(ids) : onClose())}
      onBack={onBack}
    >
      <p className="small muted cflow__asks ac-iconline">
        <Icon name="lock" />
        {t("database.readOnly")}
      </p>
      <p className="small muted cflow__text">{t("database.whoLead")}</p>
    </GrantStep>
  );
}

/**
 * Step 4: the rules of each agent with access (which tables, hidden columns,
 * limits), one agent at a time. Optional: without rules an agent reads every
 * table except the columns found sensitive.
 */
function RulesStep({ connection, agentIds, onBack, onClose }: RulesProps & { connection: DatabaseConnection }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  return (
    <AgentRulesStep<DatabasePolicy>
      agentIds={agentIds}
      lead={t("database.rulesLead", { name: connection.label })}
      onBack={onBack}
      onClose={onClose}
      queryKey={(id) => keys.agentDatabases(org.id, id)}
      savePolicy={(id, policy) => api.databases.setAgent(org.id, id, connection.id, { level: "read", policy })}
    >
      {(props) => <AgentRules connection={connection} {...props} />}
    </AgentRulesStep>
  );
}

/**
 * One agent's rules in step 4, starting from what it has. "Usar as mesmas
 * regras em" copies them to other agents in the step; each is still saved and
 * checked on its own.
 */
function AgentRules({
  agent,
  connection,
  policy,
  onChange,
  others,
  onCopy,
}: AgentRulesProps<DatabasePolicy> & { connection: DatabaseConnection }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const saved = useAgentDatabases(org.id, agent.id);
  const [copyTo, setCopyTo] = useState<string[]>([]);
  const [copied, setCopied] = useState<{ ids: string[]; undo: () => void } | null>(null);
  if (saved.isLoading) return <LoadingList count={2} />;
  const mine = saved.data?.find((d) => d.connectionId === connection.id);
  const shown = policy ?? mine?.policy ?? defaultDatabasePolicy(connection);
  return (
    <>
      <DatabaseRulesPanel
        connection={connection}
        policy={shown}
        onChange={(next) => {
          setCopied(null);
          onChange(next);
        }}
      />
      {others.length > 0 && (
        <div className="mail-rules-copy">
          <fieldset className="mail-rules__group">
            <legend className="ac-field__label">{t("database.copy.label", { name: agent.name })}</legend>
            <div className="newag__pills">
              {others.map((a) => (
                <CheckboxPill
                  key={a.id}
                  id={`db-copy-${a.id}-${connection.id}`}
                  checked={copyTo.includes(a.id)}
                  onCheckedChange={(on) => setCopyTo((ids) => (on ? [...ids, a.id] : ids.filter((x) => x !== a.id)))}
                >
                  {a.name}
                </CheckboxPill>
              ))}
            </div>
            <span className="mail-list__clear">
              <Button
                size="sm"
                disabled={copyTo.length === 0}
                onClick={() => {
                  setCopied({ ids: copyTo, undo: onCopy(copyTo, shown) });
                  setCopyTo([]);
                }}
              >
                {t("database.copy.apply")}
              </Button>
              <span className="mail-list__status" role="status">
                {copied && (
                  <span className="mail-list__clear small muted">
                    {t("database.copy.done", {
                      names: others
                        .filter((a) => copied.ids.includes(a.id))
                        .map((a) => a.name)
                        .join(", "),
                    })}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        copied.undo();
                        setCopied(null);
                      }}
                    >
                      {t("mail.list.undo")}
                    </Button>
                  </span>
                )}
              </span>
            </span>
          </fieldset>
        </div>
      )}
    </>
  );
}

/** One connected database in "Conectados": the same row as the other connectors. */
export function DatabaseRow({
  connection,
  onScope,
  ...controls
}: AccountControls & { connection: DatabaseConnection; onScope: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const servers = useServerDatabases(org.id, connection.id, connection.wholeServer);
  const { label: name, username, host, wholeServer, database, databasePrefix } = connection;
  const count = servers.data?.length ?? connection.databaseCount;
  const account = `${username}@${host}${wholeServer ? "" : `/${database}`}`;
  const details = [t("connectors.connectedAs", { account })];
  if (wholeServer && count !== null) details.push(t("database.count", { count }));
  if (wholeServer && databasePrefix) details.push(t("database.prefixRow", { prefix: databasePrefix }));
  return (
    <AccountRow
      {...controls}
      icon={<DatabaseIcon />}
      title={name}
      name={name}
      account={connection}
      chip={<Chip icon="eyeOff">{t("database.readOnlyChip")}</Chip>}
      details={details}
    >
      <Button variant="link" aria-label={t("database.scopeEditName", { name })} onClick={onScope}>
        {t("database.scopeEdit")}
      </Button>
      {wholeServer && (
        <Button
          variant="link"
          aria-label={t("database.refreshName", { name })}
          disabled={servers.refresh.isPending}
          loading={servers.refresh.isPending}
          onClick={() => servers.refresh.mutate()}
        >
          {t("database.refresh")}
        </Button>
      )}
    </AccountRow>
  );
}

/**
 * "Quais bancos" of a connected database (tested first, like a reconnect). Letting agents that already read it
 * see more databases asks once, in place: "Abrir o servidor inteiro?".
 */
export function DatabaseScopeDialog({
  connection,
  onClose,
}: {
  connection: DatabaseConnection | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { update } = useDatabaseAction(org.id);
  const [scope, setScope] = useState<"one" | "all" | null>(null);
  const [prefix, setPrefix] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<DatabaseConnectError | null>(null);
  const whole = (scope ?? (connection?.wholeServer ? "all" : "one")) === "all";
  const nextPrefix = (prefix ?? connection?.databasePrefix ?? "").trim();
  const name = connection?.label ?? "";
  const using = activeGrantCount(connection, useAgents(org.id).data);
  const close = () => {
    setScope(null);
    setPrefix(null);
    setConfirming(false);
    setError(null);
    onClose();
  };
  const save = () => {
    if (!connection) return;
    setConfirming(false);
    setError(null);
    if (whole === connection.wholeServer && (!whole || nextPrefix === (connection.databasePrefix ?? "")))
      return close();
    update.mutate(
      { connectionId: connection.id, wholeServer: whole, ...(whole ? { databasePrefix: nextPrefix } : {}) },
      {
        onSuccess: (saved) => {
          toast.show(
            saved.wholeServer && saved.databaseCount !== null
              ? t("database.connectedToastAll", { name: saved.label, count: saved.databaseCount })
              : t("database.scopeSaved", { name: saved.label }),
          );
          close();
        },
        onError: (e) => setError(databaseErrorOf(e)),
      },
    );
  };
  const submit = () =>
    connection && using > 0 && widensDatabaseScope(connection, { wholeServer: whole, databasePrefix: nextPrefix })
      ? setConfirming(true)
      : save();
  return (
    <Dialog
      open={connection !== null}
      onOpenChange={(o) => !o && close()}
      title={
        confirming
          ? nextPrefix
            ? t("database.widenTitlePrefix")
            : t("database.widenTitle")
          : t("database.scopeEditName", { name })
      }
      description={
        confirming
          ? nextPrefix
            ? t("database.widenTextPrefix", { count: using, prefix: nextPrefix })
            : t("database.widenText", { count: using })
          : undefined
      }
      closeLabel={t("common.close")}
      width={confirming ? 440 : 520}
    >
      {confirming ? (
        <DialogFooter>
          <Button onClick={() => setConfirming(false)}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={save}>
            {t("common.continue")}
          </Button>
        </DialogFooter>
      ) : (
        <form
          style={{ display: "contents" }}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Locked when={update.isPending}>
            <DialogBody className="cflow__body">
              <ScopeFields
                whole={whole}
                prefix={prefix ?? connection?.databasePrefix ?? ""}
                onScope={(v) => {
                  setScope(v);
                  setError(null);
                }}
                onPrefix={setPrefix}
              />
              {error && <Alert>{codeAndBold(t(`database.error.${error}`))}</Alert>}
            </DialogBody>
          </Locked>
          <DialogFooter>
            <Button type="button" onClick={close}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={update.isPending} loading={update.isPending}>
              {t("common.save")}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

/** "Reconectar": a new password for the same user (tested first). */
export function DatabaseReconnectDialog({
  connection,
  onClose,
}: {
  connection: DatabaseConnection | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { update } = useDatabaseAction(org.id);
  if (!connection) return null;
  return (
    <ReconnectDialog
      key={connection.id}
      kind="database"
      title={t("database.reconnectTitle", { name: connection.label })}
      description={t("database.reconnectText", { user: connection.username })}
      pending={update.isPending}
      onClose={onClose}
      save={(password, done, failed) =>
        update.mutate(
          { connectionId: connection.id, password },
          {
            onSuccess: (saved) => done(t("database.reconnected", { name: saved.label })),
            onError: (e) => failed(codeAndBold(t(`database.error.${databaseErrorOf(e)}`))),
          },
        )
      }
    />
  );
}

/** "Desconectar Produção?": always confirmed. */
export function DatabaseDisconnectDialog({
  connection,
  onClose,
}: {
  connection: DatabaseConnection | null;
  onClose: () => void;
}) {
  const { org } = useOrg();
  const { disconnect } = useDatabaseAction(org.id);
  const name = connection?.label ?? "";
  const using = activeGrantCount(connection, useAgents(org.id).data);
  return (
    <DisconnectDialog
      id={connection?.id}
      name={name}
      using={using}
      pending={disconnect.isPending}
      disconnect={disconnect.mutate}
      onClose={onClose}
    />
  );
}
