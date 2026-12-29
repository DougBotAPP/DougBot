import type { Agent, MailAccount, MailConnectError, MailPolicy, MailProviders } from "@dougbot/client";
import { keys, useAgentMail, useMailAction, useMailProviders, useMailSuggestedAddresses } from "@dougbot/client";
import { LEVELS, type Level } from "@dougbot/client/lib/access-levels";
import { canTalk, managesAgent } from "@dougbot/client/lib/audience";
import { connectRoutineAgents } from "@dougbot/client/lib/connect-routines";
import { knownErrorText } from "@dougbot/client/lib/errors";
import {
  CUSTOM_PRESET,
  choiceOf,
  defaultPolicy,
  fromMailLevel,
  isAddress,
  MAIL_ACTIONS,
  MAIL_BRANDS,
  type MailChoice,
  mailAccessOf,
  mailActionsChanged,
  mailActionsFrom,
  mailboxName,
  mailChoiceName,
  mailErrorOf,
  mailReviewTools,
  normalizePolicy,
  notIcloudMail,
  onlyForOwner,
  setMailLevel,
  splitEmails,
} from "@dougbot/client/lib/mail";
import { rowLookup } from "@dougbot/client/lib/row-lookup";
import { shownName } from "@dougbot/client/lib/shown-name";
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  HintLine,
  Icon,
  InfoHint,
  Input,
  Locked,
  Select,
  useUnsavedInDialog,
} from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AddressList } from "@/components/AddressList";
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
import { RoutineOfferRow, useRoutineOffer, useStartRoutine } from "@/components/ConnectRoutine";
import { ConnectorIcon } from "@/components/connector-icon";
import { LoadingList, useStepText } from "@/components/Loading";
import { MailRulesPanel } from "@/components/MailRules";
import { ForWhom } from "@/components/OwnerScope";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useEdited } from "@/hooks/useEdited";
import { oauthReturnPath, takesConnectorReturn } from "@/lib/desktop";
import { navigateAway } from "@/lib/navigate";
import { useToast } from "@/lib/toast";

/**
 * People's mailboxes for agents (ADR 0038), in the connectors' own shapes:
 * catalog cards (Gmail, Outlook, iCloud, Outro email), the same
 * 3-step connect flow (conectar → o que faz → quem pode usar), a connected
 * row and "Reconectar". Gmail/Outlook sign in on the provider's page;
 * iCloud and the rest take an app password, then say which other
 * addresses the mailbox has (replies go out from the one the email arrived at).
 */

export { mailChoiceName };

/** The catalog cards this server can connect (Gmail via native Google or Composio, Outlook via Composio, rest IMAP). */
export function mailChoices(providers: MailProviders | undefined): MailChoice[] {
  if (!providers) return [];
  return [
    ...(providers.google || providers.composio ? (["gmail"] as const) : []),
    ...(providers.composio ? (["outlook"] as const) : []),
    ...(providers.imap && providers.presets.some((p) => p.id === "icloud") ? (["icloud"] as const) : []),
    ...(providers.imap ? (["other"] as const) : []),
  ];
}

export function MailIcon({ choice, size = "md" }: { choice: MailChoice; size?: "md" | "lg" }) {
  const { t } = useTranslation();
  if (choice === "other") {
    return (
      <span
        className={`connector-icon${size === "lg" ? " connector-icon--lg" : ""} connector-icon--mono`}
        aria-hidden="true"
      >
        <Icon name="mail" />
      </span>
    );
  }
  return <ConnectorIcon def={MAIL_BRANDS[choice] ?? null} label={mailChoiceName(t, choice)} size={size} />;
}

/** How a mailbox connects, for the card's one tag. */
export const mailAuthKind = (choice: MailChoice) =>
  choice === "gmail" || choice === "outlook" ? "oneClick" : "appPassword";

export type MailFlowState =
  /** `connected`: the app password worked; now the mailbox's other addresses. */
  | { step: 0; choice: MailChoice; connected?: MailAccount }
  | { step: 1 | 2; account: MailAccount }
  | { step: 3; account: MailAccount; agentIds: string[] };

/** The connect flow for a mailbox: the same dialog, steps and footer as the other connectors. */
export function MailConnectFlow({
  flow,
  onChange,
  onClose,
}: {
  flow: MailFlowState | null;
  onChange: (flow: MailFlowState) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  if (!flow) return null;
  const choice = flow.step === 0 ? flow.choice : choiceOf(flow.account);
  const name = flow.step === 0 ? mailChoiceName(t, choice) : flow.account.address;
  return (
    <AccountFlow
      step={flow.step}
      name={name}
      onClose={onClose}
      kind="mail"
      tile={<MailIcon choice={choice} size="lg" />}
      firstTitle={
        flow.step === 0 && flow.connected ? t("mail.addresses.title", { address: flow.connected.address }) : undefined
      }
    >
      {flow.step === 0 &&
        (flow.connected ? (
          <AddressesStep
            account={flow.connected}
            onNext={(account) => onChange({ step: 1, account })}
            onClose={onClose}
          />
        ) : choice === "gmail" || choice === "outlook" ? (
          <OAuthStep provider={choice} onClose={onClose} />
        ) : (
          <ImapStep
            choice={choice}
            onConnected={(account) => onChange({ step: 0, choice, connected: account })}
            onClose={onClose}
          />
        ))}
      {flow.step === 1 && (
        <ActionsStep
          account={flow.account}
          onNext={() => onChange({ step: 2, account: flow.account })}
          onClose={onClose}
        />
      )}
      {flow.step === 2 && (
        <WhoStep
          key={flow.account.id}
          account={flow.account}
          onBack={() => onChange({ step: 1, account: flow.account })}
          onRules={(agentIds) => onChange({ step: 3, account: flow.account, agentIds })}
          onClose={onClose}
        />
      )}
      {flow.step === 3 && (
        <RulesStep
          account={flow.account}
          agentIds={flow.agentIds}
          onBack={() => onChange({ step: 2, account: flow.account })}
          onClose={onClose}
        />
      )}
    </AccountFlow>
  );
}

/** Step 1, Gmail/Outlook: one sentence and "Conectar com Google"; the provider sends the person back. */
function OAuthStep({ provider, onClose }: { provider: "gmail" | "outlook"; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const providers = useMailProviders(org.id);
  const { connectComposio, startGoogle } = useMailAction(org.id);
  const directGoogle = provider === "gmail" && providers.data?.google === true;
  const pending = directGoogle ? startGoogle.isPending : connectComposio.isPending;
  const company = t(`mail.company.${provider}`);
  return (
    <>
      <DialogBody className="cflow__body">
        <p className="muted cflow__text">
          {t(`mail.choice.${provider}.text`)} {t("mail.oauthText", { company })}
        </p>
        <MailForWhom />
      </DialogBody>
      <DialogFooter bar note={t("connectFlow.nothingYet")}>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          disabled={pending}
          loading={pending}
          onClick={() => {
            if (directGoogle) {
              startGoogle.mutate(
                { personal: true, returnTo: oauthReturnPath(`/org/${org.id}/settings/connectors`) },
                { onSuccess: (started) => navigateAway(started.authorizeUrl) },
              );
            } else {
              connectComposio.mutate(
                { provider, desktop: takesConnectorReturn() },
                { onSuccess: (started) => navigateAway(started.redirectUrl) },
              );
            }
          }}
        >
          {t("mail.continueWith", { company })}
        </Button>
      </DialogFooter>
    </>
  );
}

/** "Para quem" on connecting a mailbox, where the workspace has more than one person: always its person's. */
function MailForWhom() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const members = useDirectory(org.id).members.length;
  if (members <= 1) return null;
  return (
    <ForWhom
      label={t("connectors.personal.forWhom")}
      value="personal"
      locked
      note={t("connectors.personal.mailLocked")}
      onValueChange={() => {}}
    />
  );
}

/** "O que é uma senha de app?": what it is, three steps and the provider's page. */
export function AppPasswordHelp({ url, name }: { url: string | null; name: string }) {
  const { t } = useTranslation();
  return (
    <div className="mail-howto">
      <b>{t("mail.whatIs")}</b>
      <span className="small muted">{t("mail.whatIsText")}</span>
      <ol className="mail-howto__steps small">
        {(["1", "2", "3"] as const).map((n) => (
          <li key={n}>{t(`mail.step.${n}`)}</li>
        ))}
      </ol>
      {url && /^https:\/\//.test(url) && (
        <a className="ac-link small mail-howto__link" href={url} target="_blank" rel="noreferrer noopener">
          <Icon name="external" size={14} />
          {t("mail.openPage", { name })}
        </a>
      )}
    </div>
  );
}

/**
 * Step 1, iCloud and "Outro email": the address and an app password (with
 * what that is and where to make one), then "Conectar" tests the login and
 * both servers. Hosts only under "Avançado" (and only for "Outro servidor").
 */
export function ImapStep({
  choice,
  onConnected,
  onClose,
}: {
  choice: "icloud" | "other";
  onConnected: (account: MailAccount) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const providers = useMailProviders(org.id);
  const { connectImap } = useMailAction(org.id);
  const presets = providers.data?.presets ?? [];
  const others = presets.filter((p) => p.id !== "icloud");
  const [picked, setPicked] = useState<string | null>(null);
  const preset = choice === "icloud" ? "icloud" : (picked ?? others[0]?.id ?? CUSTOM_PRESET);
  const current = presets.find((p) => p.id === preset) ?? null;
  const custom = preset === CUSTOM_PRESET;
  const [address, setAddress] = useState("");
  const [password, setPassword] = useState("");
  const [username, setUsername] = useState("");
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState("993");
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("587");
  const [advanced, setAdvanced] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<MailConnectError | null>(null);
  useUnsavedInDialog(useEdited(true, [address, password, username, imapHost, imapPort, smtpHost, smtpPort]));
  const testing = useStepText(connectImap.isPending, [
    t("mail.testing.login"),
    t("mail.testing.send"),
    t("mail.testing.almost"),
  ]);
  const addressError = touched && !isAddress(address) ? t("mail.addressInvalid") : undefined;
  const webmail = choice === "icloud" ? notIcloudMail(address) : null;
  const passwordError = touched && !password.trim() ? t("mail.passwordInvalid") : undefined;
  const hostsMissing = custom && (!imapHost.trim() || !smtpHost.trim());
  const port = (v: string, fallback: number) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) && n > 0 && n < 65536 ? n : fallback;
  };

  const submit = () => {
    setTouched(true);
    setError(null);
    if (hostsMissing) setAdvanced(true);
    if (!isAddress(address) || !password.trim() || hostsMissing) return;
    connectImap.mutate(
      {
        preset,
        address: address.trim(),
        password: password.trim(),
        ...(username.trim() ? { username: username.trim() } : {}),
        ...(custom
          ? {
              imapHost: imapHost.trim(),
              imapPort: port(imapPort, 993),
              smtpHost: smtpHost.trim(),
              smtpPort: port(smtpPort, 587),
            }
          : {}),
      },
      {
        onSuccess: (account) => {
          toast.show(t("mail.connectedToast", { address: account.address }));
          onConnected(account);
        },
        onError: (e) => setError(mailErrorOf(e)),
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
      <Locked when={connectImap.isPending}>
        <DialogBody className="cflow__body">
          <p className="muted cflow__text">{t(`mail.imapText.${choice}`)}</p>
          {choice === "other" && (
            <Field label={t("mail.provider")} id="mail-preset">
              <Select
                value={preset}
                onValueChange={(v) => {
                  setPicked(v);
                  setError(null);
                }}
                options={[
                  ...others.map((p) => ({ value: p.id, label: p.label })),
                  { value: CUSTOM_PRESET, label: t("mail.providerCustom") },
                ]}
              />
            </Field>
          )}
          <Field
            label={t("mail.address")}
            id="mail-address"
            hint={
              webmail
                ? {
                    name: t("common.about", { label: t("mail.address") }),
                    text: t("mail.icloudHint", { name: webmail }),
                  }
                : undefined
            }
            error={addressError}
          >
            <Input
              type="email"
              autoComplete="email"
              inputMode="email"
              value={address}
              placeholder={t("mail.addressPlaceholder")}
              onChange={(e) => setAddress(e.target.value)}
            />
          </Field>
          <Field
            label={t("mail.password")}
            id="mail-password"
            hint={{ name: t("common.about", { label: t("mail.password") }), text: t("mail.passwordHelp") }}
            error={passwordError}
          >
            <Input
              type="password"
              autoComplete="off"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setError(null);
              }}
            />
          </Field>
          <AppPasswordHelp url={current?.appPasswordUrl ?? null} name={current?.label ?? mailChoiceName(t, choice)} />
          <p className="small muted mail-hint">
            <Icon name="info" size={14} />
            <span>{t("mail.dedicated")}</span>
          </p>
          {choice === "other" && (
            <details
              className="cflow__more"
              open={advanced || custom}
              onToggle={(e) => setAdvanced((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary>{t("mail.advanced")}</summary>
              <div className="cflow__key">
                <Field
                  label={t("mail.username")}
                  id="mail-username"
                  hint={{ name: t("common.about", { label: t("mail.username") }), text: t("mail.usernameHelp") }}
                >
                  <Input autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
                </Field>
                {custom && (
                  <>
                    <div className="mail-host">
                      <Field label={t("mail.imapHost")} id="mail-imap-host">
                        <Input value={imapHost} onChange={(e) => setImapHost(e.target.value)} />
                      </Field>
                      <Field label={t("mail.port")} id="mail-imap-port">
                        <Input inputMode="numeric" value={imapPort} onChange={(e) => setImapPort(e.target.value)} />
                      </Field>
                    </div>
                    <div className="mail-host">
                      <Field label={t("mail.smtpHost")} id="mail-smtp-host">
                        <Input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} />
                      </Field>
                      <Field label={t("mail.port")} id="mail-smtp-port">
                        <Input inputMode="numeric" value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} />
                      </Field>
                    </div>
                    {touched && hostsMissing && <Alert>{t("mail.hostsRequired")}</Alert>}
                  </>
                )}
              </div>
            </details>
          )}
          <MailForWhom />
          {error && (
            <Alert>
              {t(error === "auth" && choice === "icloud" ? "mail.error.auth_icloud" : `mail.error.${error}`)}
            </Alert>
          )}
        </DialogBody>
      </Locked>
      <DialogFooter bar note={testing ?? t("connectFlow.nothingYet")}>
        <Button type="button" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={connectImap.isPending} loading={connectImap.isPending}>
          {t("mail.connect")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * The mailbox's other addresses and the one new emails go out from, as a
 * draft: starts from what is saved plus the addresses its sent folder shows
 * (pre-filled until the person edits the list).
 */
function useAddressesDraft(account: MailAccount) {
  const { org } = useOrg();
  const suggested = useMailSuggestedAddresses(org.id, account.id);
  const [edited, setEdited] = useState<string[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const found = (suggested.data ?? []).filter((a) => a !== account.address && !account.aliases.includes(a));
  const aliases = edited ?? [...account.aliases, ...found];
  const addresses = [account.address, ...aliases];
  const chosen = picked ?? account.defaultFrom ?? account.address;
  const defaultFrom = addresses.includes(chosen) ? chosen : account.address;
  const savedFrom = account.defaultFrom ?? account.address;
  const same = aliases.length === account.aliases.length && aliases.every((a) => account.aliases.includes(a));
  return {
    searching: suggested.isLoading,
    found: edited === null && found.length > 0,
    aliases,
    addresses,
    defaultFrom,
    setAliases: (list: string[]) => setEdited(list.filter((a) => a !== account.address)),
    setDefaultFrom: setPicked,
    changed: !same || defaultFrom !== savedFrom,
    input: { aliases, defaultFrom: defaultFrom === account.address ? null : defaultFrom },
  };
}

/** "Outros endereços desta caixa" and "Emails novos saem de", for the step and the dialog. */
function AddressesFields({ account, draft }: { account: MailAccount; draft: ReturnType<typeof useAddressesDraft> }) {
  const { t } = useTranslation();
  return (
    <>
      <p className="small muted">{t("mail.addresses.main", { address: account.address })}</p>
      <AddressList
        id={`mail-aliases-${account.id}`}
        label={t("mail.addresses.others")}
        example={
          draft.searching
            ? t("mail.addresses.searching")
            : draft.found
              ? t("mail.addresses.found")
              : t("mail.addresses.othersHelp")
        }
        values={draft.aliases}
        onChange={draft.setAliases}
        split={splitEmails}
        placeholder={t("mail.addresses.placeholder")}
        invalidText={t("mail.addresses.invalid")}
      />
      {draft.addresses.length > 1 && (
        <Field
          label={t("mail.addresses.newFrom")}
          id={`mail-new-from-${account.id}`}
          hint={{
            name: t("common.about", { label: t("mail.addresses.newFrom") }),
            text: t("mail.addresses.newFromHelp"),
          }}
        >
          <Select
            value={draft.defaultFrom}
            onValueChange={draft.setDefaultFrom}
            options={draft.addresses.map((a) => ({ value: a, label: a }))}
          />
        </Field>
      )}
    </>
  );
}

/** Step 1 (IMAP), after connecting: which other addresses the mailbox has. Nothing changed = straight on. */
function AddressesStep({
  account,
  onNext,
  onClose,
}: {
  account: MailAccount;
  onNext: (account: MailAccount) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { update } = useMailAction(org.id);
  const draft = useAddressesDraft(account);
  const next = () => {
    if (!draft.changed) return onNext(account);
    update.mutate({ accountId: account.id, ...draft.input }, { onSuccess: onNext });
  };
  return (
    <>
      <Locked when={update.isPending}>
        <DialogBody className="cflow__body">
          <p className="muted cflow__text">
            <HintLine name={t("common.about", { label: t("mail.addresses.button") })} hint={t("mail.addresses.lead")}>
              {t("mail.addresses.short")}
            </HintLine>
          </p>
          <AddressesFields account={account} draft={draft} />
          {update.isError && <Alert>{knownErrorText(t, update.error) ?? t("mail.actionsError")}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter bar note={t("mail.addresses.later")}>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={update.isPending} loading={update.isPending} onClick={next}>
          {t("connectFlow.next")}
        </Button>
      </DialogFooter>
    </>
  );
}

/** "Endereços" on a connected mailbox: its other addresses and the one new emails go out from. */
export function MailAddressesDialog({ account, onClose }: { account: MailAccount | null; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={account !== null}
      onOpenChange={(o) => !o && onClose()}
      title={t("mail.addresses.title", { address: account?.address ?? "" })}
      description={t("mail.addresses.short")}
      descriptionAside={
        <InfoHint name={t("common.about", { label: t("mail.addresses.button") })}>{t("mail.addresses.lead")}</InfoHint>
      }
      closeLabel={t("common.close")}
      width={520}
    >
      {account && <AddressesDialogBody key={account.id} account={account} onClose={onClose} />}
    </Dialog>
  );
}

function AddressesDialogBody({ account, onClose }: { account: MailAccount; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { update } = useMailAction(org.id);
  const draft = useAddressesDraft(account);
  const save = () =>
    update.mutate(
      { accountId: account.id, ...draft.input },
      {
        onSuccess: () => {
          toast.show(t("mail.addresses.saved", { address: account.address }));
          onClose();
        },
      },
    );
  return (
    <>
      <Locked when={update.isPending}>
        <DialogBody className="cflow__body">
          <AddressesFields account={account} draft={draft} />
          {update.isError && <Alert>{knownErrorText(t, update.error) ?? t("mail.actionsError")}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          disabled={!draft.changed || update.isPending}
          loading={update.isPending}
          onClick={save}
        >
          {t("common.save")}
        </Button>
      </DialogFooter>
    </>
  );
}

/** "Só Ana pode dar acesso…" for anyone but who connected the mailbox; nothing for them. */
function OwnerOnlyNote({ account }: { account: MailAccount }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  if (account.ownerUserId === me.user.id) return null;
  const owner = dir.memberById.get(account.ownerUserId ?? "")?.name;
  return (
    <p className="small muted cflow__text">
      {owner ? t("mail.agent.ownerOnly", { name: owner }) : t("mail.agent.ownerOnlyUnknown")}
    </p>
  );
}

/**
 * Step 2: what agents may do in this mailbox, in the standard tool review (Consulta · Muda · Aprovação · Desligada).
 * Only who connected it loosens these, so anyone else sees them read-only.
 */
function ActionsStep({ account, onNext, onClose }: { account: MailAccount; onNext: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const mine = account.ownerUserId === me.user.id;
  const { update } = useMailAction(org.id);
  const tools = mailReviewTools(t, account);
  return (
    <AccountTools
      name={account.address}
      tools={tools}
      editable={mine}
      pending={update.isPending}
      error={update.isError && (knownErrorText(t, update.error) ?? t("mail.actionsError"))}
      onClose={onClose}
      onNext={(levels) => {
        if (!mine) return onNext();
        const chosen = mailActionsFrom(tools, levels);
        if (!mailActionsChanged(account, chosen)) return onNext();
        update.mutate({ accountId: account.id, ...chosen }, { onSuccess: onNext });
      }}
    >
      <p className="muted cflow__text">
        <HintLine
          name={t("common.about", { label: account.address })}
          hint={t("mail.toolsLead", { name: account.address })}
        >
          {t("mail.toolsShort")}
        </HintLine>
      </p>
      {!mine && <OwnerOnlyNote account={account} />}
    </AccountTools>
  );
}

const mailGrant = rowLookup<MailAccount["agents"][number]>((a) => a.agentId, "first");

/**
 * Step 3: one level per agent; each saves that agent's access to this mailbox (rules kept). Then the rules. Only who
 * connected the mailbox gives access (to agents that talk to them); anyone else here may only lower it.
 */
function WhoStep({ account, onRules, onBack, onClose }: WhoProps & { account: MailAccount }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const current = (id: string) => fromMailLevel(mailGrant(account.agents, id)?.level);
  const levelsFor = (a: Agent): Level[] => {
    const may = mailAccessOf(account, {
      userId: me.user.id,
      talks: canTalk(a),
      managesAgent: managesAgent(a) || a.ownerUserId === me.user.id,
    });
    if (may.gives) return LEVELS;
    return may.removes ? LEVELS.slice(0, LEVELS.indexOf(current(a.id)) + 1) : [current(a.id)];
  };
  const draft = useGrantDraft(current);
  const { list, agents, granted } = draft;
  // The mailbox's routine (ADR 0242): one of the agents that may read it runs it; none yet, the line says so.
  const offer = useRoutineOffer(
    account.id,
    account.ownerUserId === me.user.id &&
      !account.offActions.includes("search") &&
      !account.askActions.includes("search")
      ? "mailbox"
      : null,
    granted,
    agents.isPending,
    account.address,
  );
  const offersRoutine = connectRoutineAgents(list).length > 0;
  const startRoutine = useStartRoutine();

  return (
    <GrantStep
      draft={draft}
      levels={LEVELS}
      label={account.address}
      queryKey={keys.mail(org.id)}
      saveLevel={(id, level) => setMailLevel(api, org.id, id, account.id, level)}
      onSaved={(ids) => {
        startRoutine(offer, account.address);
        if (ids.length && account.ownerUserId === me.user.id) onRules(ids);
        else onClose();
      }}
      onBack={onBack}
      levelsFor={levelsFor}
      waiting={offersRoutine && offer.loading}
      name={(a) => (
        <span className="ac-hintline">
          <span>{a.name}</span>
          {onlyForOwner(account, a, me.user.id) && (
            <InfoHint name={t("common.about", { label: shownName(a.name) })}>
              {t("mail.agent.onlyYou", { name: a.name })}
            </InfoHint>
          )}
        </span>
      )}
    >
      <p className="small muted cflow__asks ac-iconline">
        <Icon name="lock" />
        {t("connectFlow.asksCount", { count: MAIL_ACTIONS.approval.length })}
      </p>
      <p className="small muted cflow__text">{t("mail.whoLead")}</p>
      {offersRoutine && <RoutineOfferRow offer={offer} waitsForAccess />}
      <OwnerOnlyNote account={account} />
    </GrantStep>
  );
}

/**
 * Step 4: the rules of each agent with access (which folders it reads, from
 * whom, to whom it sends), one agent at a time. Optional: without rules an
 * agent sees every folder and every send asks.
 */
function RulesStep({ account, agentIds, onBack, onClose }: RulesProps & { account: MailAccount }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  return (
    <AgentRulesStep<MailPolicy>
      agentIds={agentIds}
      lead={t("mail.rulesLead", { name: account.address })}
      onBack={onBack}
      onClose={onClose}
      queryKey={(id) => keys.agentMail(org.id, id)}
      savePolicy={async (id, policy) => {
        const saved = (await api.mail.agent(org.id, id)).find((m) => m.accountId === account.id);
        if (!saved || saved.level === "none") return;
        await api.mail.setAgent(org.id, id, account.id, {
          level: saved.level,
          canDelete: saved.canDelete,
          policy: normalizePolicy(policy),
        });
      }}
    >
      {(props) => <AgentRules account={account} {...props} />}
    </AgentRulesStep>
  );
}

/** One agent's rules in step 4, starting from what it has. */
function AgentRules({ agent, account, policy, onChange }: AgentRulesProps<MailPolicy> & { account: MailAccount }) {
  const { org } = useOrg();
  const saved = useAgentMail(org.id, agent.id);
  if (saved.isLoading) return <LoadingList count={2} />;
  const mine = saved.data?.find((m) => m.accountId === account.id);
  const shown = policy ?? (mine ? { ...defaultPolicy(), ...mine.policy } : defaultPolicy());
  return <MailRulesPanel account={account} policy={shown} onChange={onChange} />;
}

/** One connected mailbox in "Conectados": the same row as the other connectors. */
export function MailRow({
  account,
  onAddresses,
  ...controls
}: AccountControls & { account: MailAccount; onAddresses: () => void }) {
  const { t } = useTranslation();
  const choice = choiceOf(account);
  const name = account.address;
  return (
    <AccountRow
      {...controls}
      icon={<MailIcon choice={choice} />}
      title={mailChoiceName(t, choice)}
      name={name}
      account={account}
      details={[t("connectors.connectedAs", { account: name })]}
    >
      <Button variant="link" aria-label={t("mail.addresses.buttonName", { name })} onClick={onAddresses}>
        {t("mail.addresses.button")}
      </Button>
    </AccountRow>
  );
}

/** IMAP only. Gmail and Outlook sign in again instead. */
export function MailReconnectDialog({ account, onClose }: { account: MailAccount | null; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const providers = useMailProviders(org.id, account !== null);
  const { update } = useMailAction(org.id);
  if (!account) return null;
  const preset = providers.data?.presets.find((p) => p.id === account.preset);
  return (
    <ReconnectDialog
      key={account.id}
      kind="mail"
      title={t("mail.reconnectTitle", { address: account.address })}
      description={t("mail.reconnectText")}
      pending={update.isPending}
      onClose={onClose}
      save={(password, done, failed) =>
        update.mutate(
          { accountId: account.id, password },
          {
            onSuccess: (saved) => done(t("mail.reconnected", { address: saved.address })),
            onError: (e) => failed(t(`mail.error.${mailErrorOf(e)}`)),
          },
        )
      }
    >
      <AppPasswordHelp
        url={preset?.appPasswordUrl ?? null}
        name={preset?.label ?? mailChoiceName(t, choiceOf(account))}
      />
    </ReconnectDialog>
  );
}

/** "Desconectar ana@empresa.com?": always confirmed. */
export function MailDisconnectDialog({ account, onClose }: { account: MailAccount | null; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { disconnect } = useMailAction(org.id);
  // Someone else's mailbox comes without its address: its service names it, and it reads "Remover" as its row does.
  const theirs = account !== null && !account.address;
  const name = account ? account.address || mailboxName(t, account) : "";
  const using = account?.agents.length ?? 0;
  return (
    <DisconnectDialog
      id={account?.id}
      name={name}
      using={using}
      theirs={theirs}
      pending={disconnect.isPending}
      disconnect={disconnect.mutate}
      onClose={onClose}
    />
  );
}
