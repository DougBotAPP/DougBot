import { type CookingPolicy, type MissionEligibleAgent, useAgentGroups, useCookingChange } from "@dougbot/client";
import { Button, Checkbox, Dialog, DialogBody, DialogFooter, Field, Locked, Segmented, Select } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useWords } from "./words";

const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((v) => v !== id) : [...list, id]);
export function TeamDialog({
  id,
  name,
  agents,
  policy,
  limits,
  close,
}: {
  id: string;
  name: string;
  agents: MissionEligibleAgent[];
  policy?: CookingPolicy;
  limits: () => void;
  close: () => void;
}) {
  const { org } = useOrg();
  const { t } = useTranslation();
  const w = useWords();
  const groups = useAgentGroups(org.id),
    change = useCookingChange(org.id);
  const [agentIds, setAgents] = useState(policy?.agentIds ?? []),
    [groupIds, setGroups] = useState(policy?.groupIds ?? []);
  const [order, setOrder] = useState(policy?.order ?? "manual"),
    [concurrency, setLimit] = useState(policy?.concurrency ?? 1);
  const available = (groups.data ?? []).filter((g) => g.agentIds.some((id) => agents.some((a) => a.agentId === id)));
  const missing =
    agentIds.some((id) => !agents.some((a) => a.agentId === id)) ||
    groupIds.some((id) => !available.some((g) => g.id === id));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !change.isPending) close();
      }}
      title={w("team")}
      description={name}
      closeLabel={t("common.close")}
    >
      <Locked when={change.isPending}>
        <DialogBody>
          <div className="cook-row">
            <strong>{w("fixed")}</strong>
            <Button icon="settings" size="sm" disabled={change.isPending} onClick={limits}>
              {w("limits")}
            </Button>
          </div>
          <Field label={w("agents")} group>
            <div className="cook-choices">
              {agents.map((a) => (
                <label htmlFor={`cook-agent-${a.agentId}`} key={a.agentId}>
                  <Checkbox
                    id={`cook-agent-${a.agentId}`}
                    checked={agentIds.includes(a.agentId)}
                    onCheckedChange={() => setAgents(toggle(agentIds, a.agentId))}
                  />
                  {a.name}
                </label>
              ))}
            </div>
          </Field>
          {groups.isError ? (
            <ErrorState error={groups.error} onRetry={() => void groups.refetch()} />
          ) : (
            available.length > 0 && (
              <Field label={w("groups")} group>
                <div className="cook-choices">
                  {available.map((g) => (
                    <label htmlFor={`cook-group-${g.id}`} key={g.id}>
                      <Checkbox
                        id={`cook-group-${g.id}`}
                        checked={groupIds.includes(g.id)}
                        onCheckedChange={() => setGroups(toggle(groupIds, g.id))}
                      />
                      {g.name}
                    </label>
                  ))}
                </div>
              </Field>
            )
          )}
          {groups.isSuccess && missing && <span role="alert">{w("missingTeam")}</span>}
          <div>
            <Button
              size="sm"
              disabled={change.isPending || !groups.isSuccess || (!agentIds.length && !groupIds.length)}
              onClick={() => {
                setAgents([]);
                setGroups([]);
              }}
            >
              {w("clearTeam")}
            </Button>
          </div>
          <span className="cook-note">{w("all")}</span>
          <Field label={w("order")} group>
            <Segmented
              label={w("order")}
              value={order}
              onValueChange={setOrder}
              options={[
                { value: "manual", label: w("manual") },
                { value: "fifo", label: w("fifo") },
              ]}
            />
          </Field>
          <Field label={w("limit")}>
            <Select
              value={String(concurrency)}
              onValueChange={(v) => setLimit(Number(v))}
              options={Array.from({ length: 16 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
            />
          </Field>
          {change.isError && <ErrorState error={change.error} />}
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button disabled={change.isPending} onClick={close}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          loading={change.isPending}
          disabled={missing || !groups.isSuccess || change.isPending}
          onClick={() =>
            change.mutate(
              { action: "configure", projectId: id, agentIds, groupIds, order, concurrency },
              { onSuccess: close },
            )
          }
        >
          {w("save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
