import type { Credential } from "@dougbot/client";
import {
  useAddCredential,
  useAiAccounts,
  useComposioUsage,
  useCredentials,
  usePlatformKey,
  useRemoveCredential,
  useRemoveCredentialCopies,
  useRotateCredential,
  useSettings,
  useUpdateSettings,
  useUsageReport,
  useWorkspaceUsesApi,
} from "@dougbot/client";
import { keyRemovalText } from "@dougbot/client/lib/ai-accounts";
import { composioUsageText, showsComposioUsage } from "@dougbot/client/lib/composio";
import { CUSTOM_PROVIDER } from "@dougbot/client/lib/endpoints";
import { errorText, keyRefusal } from "@dougbot/client/lib/errors";
import { formatShortDate, formatUsd, relativeTime } from "@dougbot/client/lib/format";
import { can } from "@dougbot/client/lib/permissions";
import {
  keyCopiesLine,
  keyLooksValid,
  keyName,
  keyNamedAfterProvider,
  type ProviderId,
  providerGuess,
  providerLabel,
  providerOf,
  shownKeys,
} from "@dougbot/client/lib/providers";
import { parseAmount } from "@dougbot/client/lib/text";
import {
  Button,
  Card,
  CardHeader,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Field,
  Input,
  List,
  Locked,
  Menu,
  MenuItem,
  ProviderLogo,
  SettingNote,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AutoModelsRow } from "@/components/AutoModels";
import { AccountSlotsCard } from "@/components/ai/AccountSlotsCard";
import { EndpointForm } from "@/components/ai/EndpointForm";
import { FixedIpCard } from "@/components/ai/FixedIpCard";
import { HouseAiCard } from "@/components/ai/HouseAiCard";
import { WhoPicksSection } from "@/components/ai/Jev";
import { usePlanHold } from "@/components/ai/plan-hold";
import { BringOver } from "@/components/BringOver";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { ApiCard, CostBreakdownCard, PlanUsageCards, PromptCacheUsage } from "@/components/PlanUsage";
import { KeyMismatch, KeyRefused, KeySite, ProviderKeySelect } from "@/components/ProviderKey";
import { WorkspaceUsageCapsCard } from "@/components/UsageCapsCard";
import { WorkResultsCard } from "@/components/WorkResultsCard";
import { WalletEntryCard } from "@/components/wallet/WalletEntryCard";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { useToast } from "@/lib/toast";

function KeysSection() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const allowed = can(org, "manage_credentials");
  const credentials = useCredentials(org.id, allowed);
  const settings = useSettings(org.id);
  const platform = usePlatformKey(org.id);
  const updateSettings = useUpdateSettings(org.id);
  const remove = useRemoveCredential(org.id);
  const removeCopies = useRemoveCredentialCopies(org.id);
  const toast = useToast();
  const [dialog, setDialog] = useState<
    | null
    | { type: "add" }
    | { type: "rotate"; cred: Credential }
    | { type: "remove"; cred: Credential }
    | { type: "copies"; cred: Credential }
    | { type: "models"; cred: Credential }
  >(null);
  const look = useRightHandLook();
  const hold = usePlanHold();
  const plans = useAiAccounts(org.id).data?.accounts.length ?? 0;
  if (!allowed) return null;
  const all = (credentials.data ?? []).filter((c) => !c.revokedAt);
  const live = shownKeys(credentials.data ?? []);
  const noKeys = credentials.isSuccess && live.length === 0;
  // On plans alone the screen is the accounts: the first key is added from "Conectar uma IA", and this card comes
  // with it.
  if (live.length === 0 && plans > 0) return null;
  let keyDialogMode: "add" | "rotate" | null = null;
  if (dialog?.type === "add") keyDialogMode = "add";
  else if (dialog?.type === "rotate") keyDialogMode = "rotate";
  return (
    <Card aria-labelledby="sec-keys">
      <CardHeader
        id="sec-keys"
        icon="key"
        title={t("settings.keysTitle")}
        hint={{ name: t("common.about", { label: t("settings.keysTitle") }), text: t("settings.keysSubtitle") }}
        action={
          !noKeys &&
          !hold && (
            <div className="bring-over__acts">
              {/* A key of another workspace of theirs comes over sealed again for this one (ADR 9002). */}
              <BringOver orgId={org.id} allowed size="sm" />
              <Button size="sm" icon="plus" onClick={() => setDialog({ type: "add" })}>
                {t("settings.addKey")}
              </Button>
            </div>
          )
        }
      />
      {platform.data && <p className="small muted">{t("settings.platformAvailable")}</p>}
      {credentials.isLoading && <LoadingList count={2} avatar={false} trailing />}
      {hold && <SettingNote icon="alert">{t("connectAi.key.closed")}</SettingNote>}
      {noKeys && !hold && (
        <EmptyState
          size="panel"
          agent={look}
          title={t("settings.noKeysTitle")}
          actions={
            <>
              <BringOver orgId={org.id} allowed />
              <Button variant="primary" icon="plus" onClick={() => setDialog({ type: "add" })}>
                {t("settings.addKey")}
              </Button>
            </>
          }
        >
          {t("settings.noKeys")}
        </EmptyState>
      )}
      {live.length > 0 && (
        <List className="key-list">
          {live.map((c) => {
            const isDefault = settings.data?.defaultCredentialId === c.id;
            return (
              <div key={c.id} className="ac-list__row key-row ac-mediarow ac-mediarow--row">
                <span className="ac-mediarow__face">
                  <ProviderLogo id={c.provider} size="sm" />
                </span>
                <span className="ac-mediarow__head">
                  <b>{c.label}</b>
                </span>
                <span className="ac-mediarow__body small muted">
                  <span>
                    {c.endpoint
                      ? `${c.endpoint.baseURL} · `
                      : `${keyNamedAfterProvider(c) ? "" : `${providerLabel(c.provider)} · `}${t("settings.keyEndsIn", { hint: c.keyHint })} · `}
                    <span style={{ whiteSpace: "nowrap" }}>
                      {t("settings.keyAdded", { when: relativeTime(t, i18n.language, c.createdAt) })}
                    </span>
                    {c.copies ? (
                      <>
                        {" · "}
                        <span style={{ whiteSpace: "nowrap" }}>{keyCopiesLine(t, c)}</span>
                      </>
                    ) : null}
                  </span>
                </span>
                <span className="key-row__tail ac-mediarow__end ac-mediarow__end--wrap">
                  {c.endpoint ? (
                    <Button variant="link" onClick={() => setDialog({ type: "models", cred: c })}>
                      {t("endpoint.models")}
                    </Button>
                  ) : isDefault ? (
                    <Chip icon="check">{t("settings.default")}</Chip>
                  ) : (
                    <Button
                      variant="link"
                      disabled={updateSettings.isPending}
                      loading={updateSettings.isPending}
                      onClick={() => updateSettings.mutate({ defaultCredentialId: c.id })}
                    >
                      {t("settings.makeDefault")}
                    </Button>
                  )}
                  <Menu
                    align="end"
                    label={t("settings.keyMore", { label: c.label })}
                    trigger={
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        icon="more"
                        aria-label={t("settings.keyMore", { label: c.label })}
                      />
                    }
                  >
                    {!hold && (
                      <MenuItem icon="key" onSelect={() => setDialog({ type: "rotate", cred: c })}>
                        {t("settings.rotate")}
                      </MenuItem>
                    )}
                    {c.copies ? (
                      <MenuItem icon="repeat" onSelect={() => setDialog({ type: "copies", cred: c })}>
                        {t("settings.removeCopies")}
                      </MenuItem>
                    ) : null}
                    <MenuItem icon="trash" danger onSelect={() => setDialog({ type: "remove", cred: c })}>
                      {t("settings.remove")}
                    </MenuItem>
                  </Menu>
                </span>
              </div>
            );
          })}
        </List>
      )}
      {live.some((c) => c.provider === "openrouter") && <AutoModelsRow />}
      <KeyDialog
        mode={keyDialogMode}
        cred={dialog && dialog.type !== "add" ? dialog.cred : undefined}
        onClose={() => setDialog(null)}
      />
      <Dialog
        open={dialog?.type === "models"}
        onOpenChange={(o) => !o && setDialog(null)}
        title={t("endpoint.modelsTitle", { name: dialog?.type === "models" ? dialog.cred.label : "" })}
        closeLabel={t("common.close")}
        width={520}
      >
        {dialog?.type === "models" && (
          <EndpointForm
            orgId={org.id}
            credential={dialog.cred}
            onCancel={() => setDialog(null)}
            onDone={() => setDialog(null)}
          />
        )}
      </Dialog>
      <Dialog
        open={dialog?.type === "remove"}
        onOpenChange={(o) => !o && setDialog(null)}
        title={t("settings.removeTitle", { label: dialog?.type === "remove" ? dialog.cred.label : "" })}
        description={dialog?.type === "remove" ? keyRemovalText(t, dialog.cred, all, platform.data === true) : ""}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button onClick={() => setDialog(null)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            disabled={remove.isPending}
            loading={remove.isPending}
            onClick={() => {
              if (dialog?.type !== "remove") return;
              remove.mutate({ id: dialog.cred.id, purge: true, release: true }, { onSuccess: () => setDialog(null) });
            }}
          >
            {t("settings.remove")}
          </Button>
        </DialogFooter>
      </Dialog>
      <Dialog
        open={dialog?.type === "copies"}
        onOpenChange={(o) => !o && setDialog(null)}
        title={t("settings.removeCopiesTitle", { label: dialog?.type === "copies" ? dialog.cred.label : "" })}
        description={t("settings.removeCopiesText")}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button disabled={removeCopies.isPending} onClick={() => setDialog(null)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={removeCopies.isPending}
            loading={removeCopies.isPending}
            onClick={() => {
              if (dialog?.type !== "copies") return;
              removeCopies.mutate(dialog.cred.id, {
                onSuccess: ({ removed }) => {
                  toast.show(t("settings.copiesRemoved", { count: removed }));
                  setDialog(null);
                },
              });
            }}
          >
            {t("settings.removeCopies")}
          </Button>
        </DialogFooter>
      </Dialog>
    </Card>
  );
}

/**
 * Adds or rotates a key. The Connect dialog (`ConnectAi`) opens it to add one with the provider it
 * guessed, or the key a person pasted in the chat, and hears when it was saved (`onAdded`).
 */
function KeyDialog({
  mode,
  cred,
  onClose,
  provider: suggested,
  apiKey: pasted,
  title,
  onAdded,
}: {
  mode: "add" | "rotate" | null;
  cred: Credential | undefined;
  onClose: () => void;
  provider?: string;
  apiKey?: string;
  title?: string;
  onAdded?: (cred: Credential) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const add = useAddCredential(org.id, true);
  const rotate = useRotateCredential(org.id, true);
  const [refused, setRefused] = useState<ReturnType<typeof keyRefusal>>(null);
  const failed = (e: unknown) => {
    setRefused(keyRefusal(t, e));
    if (!keyRefusal(t, e)) toast.show(errorText(t, e), "error");
  };
  const unchecked = (saved: Credential) => {
    if (saved.check === "unchecked")
      toast.show(t("connectAi.key.savedUnchecked", { provider: keyName(saved) }), "info");
  };
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [provider, setProvider] = useState<ProviderId>("anthropic");
  // "Outro provedor" (ADR 0146): its own form instead of a key's.
  const [custom, setCustom] = useState(false);
  const [workspaceId, setWorkspaceId] = useState("");
  const [touched, setTouched] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the form each time it opens
  useEffect(() => {
    setLabel("");
    setApiKey(pasted ?? "");
    setWorkspaceId("");
    setProvider(providerGuess(pasted, suggested ?? cred?.provider));
    setCustom(mode === "add" && suggested === CUSTOM_PROVIDER);
    setTouched(false);
    setRefused(null);
  }, [mode, cred]);
  // An endpoint's key (ADR 0146) has no published format: the server's 8-character floor is the whole check.
  const endpointKey = cred?.provider === CUSTOM_PROVIDER;
  const valid = endpointKey ? apiKey.trim().length >= 8 : keyLooksValid(provider, apiKey);
  let error: ReactNode;
  if (touched && !valid) {
    if (mode === "add") {
      error = <KeyMismatch provider={provider} apiKey={apiKey} onPick={setProvider} />;
    } else if (endpointKey) {
      error = t("settings.keyInvalid");
    } else {
      error = t(`onboarding.keyInvalid.${provider}`);
    }
  }
  const pending = add.isPending || rotate.isPending;
  const providerSelect = (
    <Field label={t("settings.provider")} id="key-provider">
      <ProviderKeySelect
        value={custom ? CUSTOM_PROVIDER : provider}
        disabled={pending}
        onChange={(v) => {
          setCustom(v === CUSTOM_PROVIDER);
          if (v !== CUSTOM_PROVIDER) setProvider(v);
        }}
      />
    </Field>
  );
  return (
    <Dialog
      open={mode !== null}
      onOpenChange={(o) => !o && onClose()}
      title={
        mode === "rotate"
          ? t("settings.rotateTitle", { label: cred?.label ?? "" })
          : (title ?? t("settings.addKeyTitle"))
      }
      description={mode === "rotate" ? t("settings.rotateHelp") : undefined}
      closeLabel={t("common.close")}
      width={440}
    >
      {custom && mode === "add" ? (
        <EndpointForm
          orgId={org.id}
          lead={providerSelect}
          onCancel={onClose}
          onDone={(saved) => {
            onAdded?.(saved);
            onClose();
          }}
        />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (!valid) return;
            setRefused(null);
            if (mode === "rotate" && cred) {
              rotate.mutate(
                { id: cred.id, apiKey: apiKey.trim() },
                {
                  onError: failed,
                  onSuccess: (saved) => {
                    toast.show(t("settings.rotated"));
                    unchecked(saved);
                    onClose();
                  },
                },
              );
            } else {
              add.mutate(
                {
                  provider,
                  label: label.trim() || providerLabel(provider),
                  apiKey: apiKey.trim(),
                  ...(provider === "anthropic" && workspaceId.trim() ? { workspaceId: workspaceId.trim() } : {}),
                },
                {
                  onError: failed,
                  onSuccess: (saved) => {
                    if (saved.reused) toast.show(t("settings.keyResaved"));
                    unchecked(saved);
                    onAdded?.(saved);
                    onClose();
                  },
                },
              );
            }
          }}
        >
          <Locked when={pending}>
            <DialogBody>
              {mode === "add" && providerSelect}
              {mode === "add" && (
                <Field label={t("settings.keyLabel")} id="key-label">
                  <Input
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder={t("settings.keyLabelPlaceholder", { provider: providerLabel(provider) })}
                  />
                </Field>
              )}
              <Field
                label={t("settings.keyValue")}
                id="key-value-set"
                error={error}
                example={endpointKey ? undefined : <KeySite provider={provider} />}
              >
                <Input
                  type="password"
                  autoComplete="off"
                  placeholder={endpointKey ? undefined : providerOf(provider)?.placeholder}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </Field>
              {refused && <KeyRefused refusal={refused} />}
              {mode === "add" && provider === "anthropic" && (
                <Field
                  label={t("onboarding.anthropicWorkspace")}
                  id="key-ws-set"
                  hint={{
                    name: t("common.about", { label: t("onboarding.anthropicWorkspace") }),
                    text: t("onboarding.anthropicWorkspaceHelp"),
                  }}
                >
                  <Input
                    value={workspaceId}
                    onChange={(e) => setWorkspaceId(e.target.value)}
                    placeholder={t("settings.workspaceIdPlaceholder")}
                    autoComplete="off"
                  />
                </Field>
              )}
            </DialogBody>
          </Locked>
          <DialogFooter>
            <Button onClick={onClose} disabled={pending}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" loading={pending}>
              {mode === "rotate" ? t("settings.rotate") : t("settings.saveKey")}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

/**
 * IA e uso › Resumo: the workspace's AI accounts, then its provider keys (on plans alone, once it has one). What bills per use
 * (the API per agent, its spend by kind, the default budget) shows only once the workspace uses the API
 * (`workspaceUsesApi`): on plans alone there is no budget to show.
 */
export function UsageSection() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const [computerId, setComputerId] = useState("all");
  const usesApi = useWorkspaceUsesApi(org.id);
  const allowed = can(org, "view_usage") && usesApi;
  const report = useUsageReport(org.id, allowed);
  // Calls, not money: every member sees them.
  const composio = useComposioUsage(org.id);
  return (
    <>
      <Card padded>
        <CardHeader
          title={t("aiCockpit.title")}
          subtitle={t("aiCockpit.subtitle")}
          action={
            <Button asChild size="sm">
              <Link to="/org/$orgId/ai" params={{ orgId: org.id }}>
                {t("aiCockpit.openCockpit")}
              </Link>
            </Button>
          }
        />
      </Card>
      <WalletEntryCard />
      <CostBreakdownCard />
      {can(org, "view_usage") && <WorkResultsCard key={org.id} />}
      <PlanUsageCards machineId={computerId === "all" ? undefined : computerId} />
      <AccountSlotsCard computerId={computerId} onComputerChange={setComputerId} />
      <WorkspaceUsageCapsCard />
      {composio.data && showsComposioUsage(composio.data) && (
        <Card>
          <span className="small">{composioUsageText(t, i18n.language, composio.data)}</span>
        </Card>
      )}
      <KeysSection />
      <HouseAiCard />
      <FixedIpCard />
      {usesApi && <ApiCard />}
      <PromptCacheUsage />
      {allowed && (
        <Card aria-labelledby="sec-usage">
          <CardHeader id="sec-usage" icon="chart" title={t("settings.usageTitle")} />
          {report.isLoading && <LoadingList count={4} avatar={false} trailing />}
          {report.isError && !report.data && <ErrorState error={report.error} onRetry={() => void report.refetch()} />}
          {report.data && (
            <>
              <span className="small muted">
                {t("settings.usageTotal", {
                  amount: formatUsd(i18n.language, report.data.totalUsd),
                  since: formatShortDate(i18n.language, report.data.since),
                })}
              </span>
              <div>
                {report.data.byKind.map((k) => (
                  <div key={k.kind} className="connector-row">
                    <span className="connector-row__name">{t(`settings.kinds.${k.kind}`)}</span>
                    <span className="connector-row__granted tabular">
                      {t("settings.usageCalls", { count: k.calls })}
                    </span>
                    <span className="tabular">{formatUsd(i18n.language, k.costUsd)}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </Card>
      )}
      {allowed && <DefaultBudgetCard />}
      <WhoPicksSection />
    </>
  );
}

/** Budget of every agent without its own; members only ever see percentages of it. */
function DefaultBudgetCard() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const settings = useSettings(org.id);
  const update = useUpdateSettings(org.id);
  const toast = useToast();
  const editable = can(org, "configure");
  const saved = settings.data?.defaultAgentBudgetUsd;
  const [value, setValue] = useState("");
  useEffect(() => {
    if (saved !== undefined) setValue(new Intl.NumberFormat(i18n.language).format(saved));
  }, [saved, i18n.language]);
  const amount = parseAmount(value);
  const invalid = value.trim() !== "" && !(amount > 0);
  const dirty = saved !== undefined && amount > 0 && amount !== saved;
  return (
    <Card aria-labelledby="sec-default-budget">
      <CardHeader id="sec-default-budget" icon="wallet" title={t("settings.defaultBudgetTitle")} />
      <form
        className="row"
        style={{ gap: 12, alignItems: "flex-end" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!dirty) return;
          update.mutate(
            { defaultAgentBudgetUsd: amount },
            { onSuccess: () => toast.show(t("settings.defaultBudgetSaved")) },
          );
        }}
      >
        <Locked when={update.isPending}>
          <Field
            label={t("settings.defaultBudget")}
            id="set-default-budget"
            hint={{
              name: t("common.about", { label: t("settings.defaultBudget") }),
              text: t("settings.defaultBudgetHelp"),
            }}
            error={invalid ? t("agent.budgetInvalid") : undefined}
          >
            <Input
              inputMode="decimal"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              readOnly={!editable}
              disabled={saved === undefined}
            />
          </Field>
        </Locked>
        {editable && (
          <Button type="submit" variant="primary" disabled={!dirty || update.isPending} loading={update.isPending}>
            {t("common.save")}
          </Button>
        )}
      </form>
    </Card>
  );
}
