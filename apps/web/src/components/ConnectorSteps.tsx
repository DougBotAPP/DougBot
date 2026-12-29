import { type Agent, useAgents } from "@dougbot/client";
import type { Level } from "@dougbot/client/lib/access-levels";
import { agentsUsing } from "@dougbot/client/lib/connected";
import { errorText } from "@dougbot/client/lib/errors";
import { shownName } from "@dougbot/client/lib/shown-name";
import { emptyReview, type ReviewState, type ReviewTool } from "@dougbot/client/lib/tool-review";
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Locked, Segmented } from "@dougbot/ui";
import { type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { FlowTitle } from "@/components/FlowTitle";
import { LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { reviewNote, ToolLevelsView, ToolReview } from "@/components/ToolReview";
import { useToast } from "@/lib/toast";

type Navigation = { onBack: () => void; onClose: () => void };
export type WhoProps = Navigation & { onRules: (agentIds: string[]) => void };
export type RulesProps = Navigation & { agentIds: string[] };

type AccountKind = "mail" | "database";

export function AccountFlow({
  kind,
  step,
  name,
  tile,
  firstTitle,
  onClose,
  children,
}: {
  kind: AccountKind;
  step: 0 | 1 | 2 | 3;
  name: string;
  tile: ReactNode;
  firstTitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const title =
    step === 0
      ? (firstTitle ?? t("connectFlow.connectTitle", { name }))
      : step === 1
        ? t("connectFlow.toolsTitle", { name })
        : step === 2
          ? t("connectFlow.whoTitle", { name })
          : t(`${kind}.rulesTitle`, { name });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={<FlowTitle tile={tile}>{title}</FlowTitle>}
      closeLabel={t("common.close")}
      width={620}
      className="cflow"
    >
      <ol className="cflow__steps" aria-label={t("connectFlow.steps")}>
        {([0, 1, 2, 3] as const).map((i) => (
          <li key={i} data-on={i <= step || undefined} aria-current={i === step ? "step" : undefined}>
            <span className="ac-visually-hidden">{i === 3 ? t(`${kind}.rulesStep`) : t(`connectFlow.step.${i}`)}</span>
          </li>
        ))}
      </ol>
      {children}
    </Dialog>
  );
}

export function AccountTools({
  name,
  tools,
  pending,
  error,
  editable = true,
  onNext,
  onClose,
  children,
}: {
  name: string;
  tools: ReviewTool[];
  pending: boolean;
  error: ReactNode;
  editable?: boolean;
  onNext: (levels: ReviewState["levels"]) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [state, setState] = useState(emptyReview);
  return (
    <>
      <Locked when={pending}>
        <DialogBody className="cflow__body tr-body">
          {children}
          {editable ? (
            <ToolReview name={name} tools={tools} state={state} onChange={setState} onMoved={(m) => toast.show(m)} />
          ) : (
            <ToolLevelsView tools={tools} />
          )}
          {error && <Alert>{error}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter bar note={editable ? reviewNote(t, tools, state) : undefined}>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={pending} loading={pending} onClick={() => onNext(state.levels)}>
          {t("connectFlow.next")}
        </Button>
      </DialogFooter>
    </>
  );
}

/** Keyed by account so switching or dismissing it discards that form's local draft. */
export function ReconnectDialog({
  kind,
  title,
  description,
  pending,
  save,
  onClose,
  children,
}: {
  kind: AccountKind;
  title: string;
  description: string;
  pending: boolean;
  save: (value: string, done: (message: string) => void, failed: (message: ReactNode) => void) => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [password, setPassword] = useState("");
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<ReactNode>(null);
  const mail = kind === "mail";
  const value = mail ? password.trim() : password;
  const label = t(`${kind}.password`);
  return (
    <Dialog
      open
      unsaved={password.length > 0}
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description={description}
      closeLabel={t("common.close")}
      width={480}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (pending) return;
          setTouched(true);
          setError(null);
          if (value)
            save(
              value,
              (message) => {
                toast.show(message);
                onClose();
              },
              setError,
            );
        }}
      >
        <Locked when={pending}>
          <DialogBody className="cflow__body">
            <Field
              label={label}
              id={mail ? "mail-reconnect-password" : "db-reconnect-password"}
              hint={{ name: t("common.about", { label }), text: t("mail.passwordHelp") }}
              error={touched && !value ? t(`${kind}.passwordInvalid`) : undefined}
            >
              <Input
                type="password"
                autoComplete={mail ? "off" : "new-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            {children}
            {error && <Alert>{error}</Alert>}
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={pending} loading={pending}>
            {t("mail.reconnect")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export function useGrantDraft(current: (id: string) => Level) {
  const { org } = useOrg();
  const agents = useAgents(org.id);
  const list = agents.data ?? [];
  const [who, setWho] = useState(new Map<string, Level>());
  const levelOf = (id: string) => who.get(id) ?? current(id);
  const granted = list.filter((a) => levelOf(a.id) !== "none");
  return { agents, list, setWho, levelOf, current, granted };
}

export function GrantStep({
  draft,
  levels,
  levelsFor = () => levels,
  name = (a) => <span>{a.name}</span>,
  label,
  queryKey,
  saveLevel,
  onSaved,
  waiting = false,
  onBack,
  children,
}: {
  draft: ReturnType<typeof useGrantDraft>;
  levels: Level[];
  levelsFor?: (a: Agent) => Level[];
  name?: (a: Agent) => ReactNode;
  label: string;
  queryKey: QueryKey;
  saveLevel: (id: string, level: Level) => Promise<unknown>;
  onSaved: (ids: string[]) => void;
  waiting?: boolean;
  onBack: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { agents, list, setWho, levelOf, current, granted } = draft;
  const qc = useQueryClient();
  const toast = useToast();
  const grant = useMutation({
    mutationFn: async () => {
      for (const { id } of list) {
        const level = levelOf(id);
        if (level !== current(id)) await saveLevel(id, level);
      }
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey });
      toast.show(t("connectFlow.saved", { count: granted.length, name: label }));
      onSaved(granted.map((a) => a.id));
    },
  });
  const applyAll = (level: Level) =>
    setWho((previous) => {
      const next = new Map(previous);
      for (const a of list) if (levelsFor(a).includes(level)) next.set(a.id, level);
      return next;
    });
  const levelLabel = (l: Level) => t(`access.level.${l}`);
  const busy = grant.isPending || waiting;
  return (
    <>
      <Locked when={grant.isPending}>
        <DialogBody className="cflow__body">
          {agents.isLoading ? (
            <LoadingList count={3} />
          ) : list.length === 0 ? (
            <p className="muted">{t("connectFlow.noAgents")}</p>
          ) : (
            <>
              <div className="cflow__all">
                <span className="small muted">{t("connectFlow.all")}</span>
                {levels.map((l) => (
                  <Button
                    key={l}
                    size="sm"
                    variant="ghost"
                    aria-label={t("connectFlow.allLevel", { level: levelLabel(l) })}
                    onClick={() => applyAll(l)}
                  >
                    {levelLabel(l)}
                  </Button>
                ))}
              </div>
              <ul className="cflow-agents">
                {list.map((a) => (
                  <li key={a.id} className="cflow-agent">
                    <AgentAvatar agentId={a.id} name={a.name} size="sm" />
                    <span className="cflow-agent__name">
                      {name(a)}
                      {a.role && <span className="small muted">{a.role}</span>}
                    </span>
                    <Segmented
                      size="sm"
                      label={t("connectFlow.levelOf", { name: a.name })}
                      value={levelOf(a.id)}
                      onValueChange={(l) => setWho((w) => new Map(w).set(a.id, l))}
                      options={levelsFor(a).map((l) => ({ value: l, label: levelLabel(l) }))}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
          {children}
          {grant.isError && <Alert>{errorText(t, grant.error)}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter bar>
        <Button disabled={grant.isPending} onClick={onBack}>
          {t("connectFlow.back")}
        </Button>
        <Button variant="primary" disabled={!agents.isSuccess || busy} loading={busy} onClick={() => grant.mutate()}>
          {granted.length > 0 ? t("connectFlow.next") : t("connectFlow.grant")}
        </Button>
      </DialogFooter>
    </>
  );
}

export interface AgentRulesProps<P> {
  agent: Agent;
  policy: P | undefined;
  onChange: (policy: P) => void;
  others: Agent[];
  onCopy: (ids: string[], policy: P) => () => void;
}

/** One draft per agent. Switching tabs remounts local fields, retaining the unsaved policies. */
export function AgentRulesStep<P extends object>({
  agentIds,
  lead,
  savePolicy,
  queryKey,
  onClose,
  onBack,
  children,
}: RulesProps & {
  lead: string;
  savePolicy: (id: string, policy: P) => Promise<unknown>;
  queryKey: (id: string) => QueryKey;
  children: (props: AgentRulesProps<P>) => ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const agents = agentsUsing(useAgents(org.id).data ?? [], agentIds);
  const [agentId, setAgentId] = useState(agentIds[0] ?? "");
  const [edits, setEdits] = useState(new Map<string, P>());
  const save = useMutation({
    mutationFn: async () => {
      for (const [id, policy] of edits) {
        await savePolicy(id, policy);
      }
    },
    onSuccess: () => {
      for (const id of edits.keys()) void qc.invalidateQueries({ queryKey: queryKey(id) });
      if (edits.size > 0) toast.show(t("mail.rulesSaved"));
      onClose();
    },
  });
  const agent = agents.find((a) => a.id === agentId) ?? agents[0];
  return (
    <>
      <Locked when={save.isPending}>
        <DialogBody className="cflow__body">
          <p className="muted cflow__text">{lead}</p>
          {agents.length > 1 && (
            <Segmented
              size="sm"
              label={t("mail.rulesAgent")}
              value={agent?.id ?? ""}
              onValueChange={setAgentId}
              options={agents.map((a) => ({ value: a.id, label: shownName(a.name) }))}
            />
          )}
          {agent && (
            <div key={agent.id} className="mail-rules-step">
              <span className="mail-rules-step__who">
                <AgentAvatar agentId={agent.id} name={agent.name} size="sm" />
                <b>{agent.name}</b>
              </span>
              {children({
                agent,
                policy: edits.get(agent.id),
                onChange: (policy) => setEdits((e) => new Map(e).set(agent.id, policy)),
                others: agents.filter((a) => a.id !== agent.id),
                onCopy: (ids, policy) => {
                  setEdits((e) => new Map([...e, ...ids.map((id) => [id, policy] as const)]));
                  return () =>
                    setEdits((e) => {
                      const next = new Map(e);
                      for (const id of ids) {
                        if (next.get(id) !== policy) continue;
                        const before = edits.get(id);
                        if (before) next.set(id, before);
                        else next.delete(id);
                      }
                      return next;
                    });
                },
              })}
            </div>
          )}
          {save.isError && <Alert>{t("mail.agent.saveError.unknown")}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter bar note={t("mail.rulesLater")}>
        <Button disabled={save.isPending} onClick={onBack}>
          {t("connectFlow.back")}
        </Button>
        <Button variant="primary" disabled={save.isPending} loading={save.isPending} onClick={() => save.mutate()}>
          {edits.size > 0 ? t("mail.rulesSave") : t("mail.rulesSkip")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function DisconnectDialog({
  id,
  name,
  using,
  theirs = false,
  pending,
  disconnect,
  onClose,
  successMessage,
  onSuccess,
  children,
}: {
  id: string | undefined;
  name: string;
  using: number;
  theirs?: boolean;
  pending: boolean;
  disconnect: (id: string, options: { onSuccess: () => void }) => void;
  onClose: () => void;
  successMessage?: string;
  onSuccess?: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  return (
    <Dialog
      open={id !== undefined}
      onOpenChange={(o) => !o && onClose()}
      title={t(theirs ? "connectors.personal.removeTitle" : "connectors.disconnectTitle", { name })}
      description={using > 0 ? t("connectors.disconnectText", { count: using }) : t("connectors.disconnectTextNone")}
      closeLabel={t("common.close")}
      width={440}
    >
      {children}
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="danger"
          disabled={pending}
          loading={pending}
          onClick={() =>
            id !== undefined &&
            disconnect(id, {
              onSuccess: () => {
                onSuccess?.();
                toast.show(successMessage ?? t("connectors.disconnected", { name }));
                onClose();
              },
            })
          }
        >
          {t(theirs ? "connectors.personal.remove" : "connectors.disconnect")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
