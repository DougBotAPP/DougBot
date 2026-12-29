import { useAssignComputerBatch } from "@dougbot/client";
import { batchStillValid, type ComputerBatch } from "@dougbot/client/lib/computer";
import { errorText } from "@dougbot/client/lib/errors";
import { computerKind, computerState, machineTitle } from "@dougbot/client/lib/machines";
import {
  Button,
  Checkbox,
  ComputerPortrait,
  Dialog,
  DialogBody,
  DialogFooter,
  Icon,
  List,
  Radio,
  RadioGroup,
  Select,
} from "@dougbot/ui";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

type Draft = { options: ComputerBatch[]; target: ComputerBatch; excluded: Set<string> };

export function BulkComputer({ batches, emptyLabel }: { batches: ComputerBatch[]; emptyLabel: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const save = useAssignComputerBatch(org.id, batches);
  const batchByMachineId = useMemo(() => {
    const map = new Map<string, ComputerBatch>();
    for (const batch of batches) {
      if (!map.has(batch.machine.id)) map.set(batch.machine.id, batch);
    }
    return map;
  }, [batches]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const prefix = useId();
  const title = t("computers.batch.all");
  const host = t("machines.host.label");
  const retry = save.retryBatch;
  const start = (target: ComputerBatch, options: ComputerBatch[]) => setDraft({ options, target, excluded: new Set() });
  const first = batches[0];
  const controls = first ? (
    <>
      <Button size="sm" icon="computer" onClick={() => start(first, batches)}>
        {title}
      </Button>
      {retry && (
        <div className="computers-batch__retry" role="alert">
          <span>{t("computers.batch.failed", { names: retry.agents.map((agent) => agent.name).join(", ") })}</span>
          <button type="button" className="ac-link" onClick={() => start(retry, [retry])}>
            {t("common.retry")}
          </button>
        </div>
      )}
    </>
  ) : null;
  if (!draft) return controls;
  const { target, options, excluded } = draft;
  const selected = target.agents.filter((agent) => !excluded.has(agent.id));
  const plan = { ...target, agents: selected };
  const current = batchByMachineId.get(target.machine.id);
  const valid = batchStillValid(plan, current);
  const computer = machineTitle(target.machine, host);
  const toggle = (id: string, checked: boolean) => {
    const next = new Set(excluded);
    if (checked) next.delete(id);
    else next.add(id);
    setDraft({ ...draft, excluded: next });
  };
  const submit = () => {
    if (!selected.length || !valid || save.isPending) return;
    save.mutate(plan, {
      onSuccess: (failed) => {
        setDraft(null);
        if (!failed.length) toast.show(t("computers.batch.done", { computer }));
      },
      onError: (error) => toast.show(errorText(t, error), "error"),
    });
  };
  const choose = (id: string) => {
    const next = options.find((option) => option.machine.id === id);
    if (next) setDraft({ ...draft, target: next });
  };
  const mixed = target.agents.some((agent) => agent.from) && target.agents.some((agent) => !agent.from);
  return (
    <>
      {controls}
      <Dialog
        open
        width={540}
        title={title}
        closeLabel={t("common.close")}
        onOpenChange={(open) => {
          if (!open && !save.isPending) setDraft(null);
        }}
      >
        <DialogBody>
          {options.length > 4 ? (
            <Select
              aria-label={t("computers.batch.target")}
              value={target.machine.id}
              onValueChange={choose}
              disabled={save.isPending}
              options={options.map(({ machine }) => ({
                value: machine.id,
                label: machineTitle(machine, host),
                description: t(`computers.agents.state.${computerState(machine)}`),
              }))}
            />
          ) : (
            <RadioGroup
              className="computers-batch__targets"
              aria-label={t("computers.batch.target")}
              value={target.machine.id}
              onValueChange={choose}
            >
              {options.map(({ machine }) => {
                const status = computerState(batchByMachineId.get(machine.id)?.machine ?? machine);
                const id = `${prefix}-target-${machine.id}`;
                return (
                  <label
                    key={machine.id}
                    htmlFor={id}
                    className="ac-option"
                    data-state={machine.id === target.machine.id ? "checked" : "unchecked"}
                  >
                    <ComputerPortrait kind={computerKind(machine.os)} state={status} />
                    <span className="computers-batch__text">
                      <strong>{machineTitle(machine, host)}</strong>
                      <span className="small muted">{t(`computers.agents.state.${status}`)}</span>
                    </span>
                    <Radio id={id} value={machine.id} disabled={save.isPending} />
                  </label>
                );
              })}
            </RadioGroup>
          )}
          <div className="computers-batch__group">
            <div className="computers-batch__tools">
              <label htmlFor={prefix}>
                <Checkbox
                  id={prefix}
                  disabled={save.isPending}
                  checked={selected.length === target.agents.length ? true : selected.length ? "indeterminate" : false}
                  onCheckedChange={(on) =>
                    setDraft({ ...draft, excluded: new Set(on ? [] : target.agents.map((agent) => agent.id)) })
                  }
                />
                {t("computers.batch.everyone")}
              </label>
              {mixed && (
                <button
                  type="button"
                  className="ac-link"
                  disabled={save.isPending}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      excluded: new Set(
                        options.flatMap((option) =>
                          option.agents.filter((agent) => agent.from).map((agent) => agent.id),
                        ),
                      ),
                    })
                  }
                >
                  {t("computers.batch.unassigned")}
                </button>
              )}
            </div>
            <List role="group" aria-label={t("computers.batch.summary", { computer, count: selected.length })}>
              {target.agents.map((agent) => {
                const id = `${prefix}-agent-${agent.id}`;
                return (
                  <label key={agent.id} htmlFor={id} className="ac-list__row computers-batch__agent">
                    <Checkbox
                      id={id}
                      disabled={save.isPending}
                      checked={!excluded.has(agent.id)}
                      onCheckedChange={(on) => toggle(agent.id, on)}
                    />
                    <AgentAvatar agentId={agent.id} size="sm" name={agent.name} />
                    <span className="computers-batch__text">
                      <strong>{agent.name}</strong>
                      <span className="small muted">{agent.from ? machineTitle(agent.from, host) : emptyLabel}</span>
                    </span>
                  </label>
                );
              })}
            </List>
          </div>
          {!valid && !save.isPending ? (
            <p role="alert">{t("computers.batch.changed")}</p>
          ) : (
            selected.some((agent) => agent.from) && (
              <p className="ac-iconline small muted">
                <Icon name="info" size={16} />
                <span>{t("computers.batch.warning")}</span>
              </p>
            )
          )}
        </DialogBody>
        <DialogFooter
          note={
            <span role="status" className="computers-batch__note">
              {save.progress ?? t("computers.batch.destination", { computer, count: selected.length })}
            </span>
          }
        >
          <Button disabled={save.isPending} onClick={() => setDraft(null)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            loading={save.isPending}
            disabled={!selected.length || !valid || save.isPending}
            onClick={submit}
          >
            {t("computers.agents.assign")}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
