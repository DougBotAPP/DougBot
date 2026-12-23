import type { MachineAccountKind } from "@dougbot/client";
import { ownSignInTitle } from "@dougbot/client/lib/ai-accounts";
import { type StuckAgent, stuckLine, useQuotaSwitch, useStuckAgents } from "@dougbot/client/lib/no-quota";
import { Button, Card, Checkbox, GroupHeading, Icon, Locked, OptionList, ProviderLogo, SettingNote } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useConnectAi, useMayConnectAi } from "@/components/ConnectAi";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

export function NoQuota() {
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const stuck = useStuckAgents(org.id, dir.agents, me.user.id);
  if (dir.loading || stuck.length === 0) return null;
  return <Section stuck={stuck} />;
}

function Section({ stuck }: { stuck: StuckAgent[] }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const connect = useConnectAi();
  const mayConnect = useMayConnectAi();
  const dir = useDirectory(org.id);
  const [done, setDone] = useState<string | null>(null);
  const quota = useQuotaSwitch(org.id, stuck, {
    t,
    org,
    memberById: dir.memberById,
    ownTitle: (kind, plan) => ownSignInTitle(t, { kind: kind as MachineAccountKind, plan }),
    onDone: setDone,
    onError: (message) => toast.show(message, "error"),
  });

  return (
    <section className="aip-group" aria-labelledby="aip-quota">
      <GroupHeading id="aip-quota" title={t("aiPanel.noQuota.title")} count={stuck.length} />
      <Card className="aip-quota">
        <Locked when={quota.busy}>
          <p className="aip-quota__sub">{t("aiPanel.noQuota.sub")}</p>
          {done && (
            <SettingNote icon="check" success live>
              {done}
            </SettingNote>
          )}
          <ul className="aip-quota__agents" aria-label={t("aiPanel.noQuota.agents")}>
            {stuck.map((s) => {
              const id = `aip-quota-${s.agent.id}`;
              const o = quota.outcome(s);
              return (
                <li key={s.agent.id} className="aip-quota__agent">
                  <Checkbox
                    id={id}
                    checked={!quota.off.has(s.agent.id)}
                    onCheckedChange={(on) => quota.toggle(s.agent.id, on)}
                  />
                  <label htmlFor={id} className="aip-quota__who">
                    <AgentAvatar agentId={s.agent.id} size="sm" name={s.agent.name} />
                    <b className="aip-quota__name">{s.agent.name}</b>
                    <span className="aip-quota__line ac-iconline">
                      {s.account && s.reason === "plan" && <ProviderLogo id={s.account.mark} size="xs" />}
                      {stuckLine(t, i18n.language, s)}
                    </span>
                    {o && (
                      <span className="aip-quota__outcome" data-ok={o.ok || undefined}>
                        {o.text}
                      </span>
                    )}
                  </label>
                </li>
              );
            })}
          </ul>
          <h3 className="aip-quota__label" id="aip-quota-to">
            {t("aiPanel.noQuota.to")}
          </h3>
          {quota.targets.length === 0 ? (
            <>
              <SettingNote icon="alert">{t("aiPanel.dialog.noneLimited")}</SettingNote>
              {connect && mayConnect && (
                <span className="ac-acts">
                  <Button icon="plus" onClick={() => connect.open({})}>
                    {t("aiPanel.dialog.connect")}
                  </Button>
                </span>
              )}
            </>
          ) : (
            <>
              <OptionList
                aria-labelledby="aip-quota-to"
                value={quota.targetKey ?? ""}
                onValueChange={quota.setChosenKey}
                options={quota.targets.map((p) => ({
                  value: p.key,
                  leading: p.mark ? <ProviderLogo id={p.mark} size="sm" /> : <Icon name="key" size={20} />,
                  title: p.title,
                  description: p.description,
                  ...(p.usage === undefined ? {} : { side: p.usage }),
                }))}
              />
              <span className="ac-acts aip-quota__acts">
                {quota.checking && <span className="small muted">{t("aiPanel.noQuota.checking")}</span>}
                <Button
                  variant="primary"
                  loading={quota.busy}
                  disabled={quota.disabled}
                  onClick={() => void quota.run()}
                >
                  {quota.action}
                </Button>
              </span>
            </>
          )}
        </Locked>
      </Card>
    </section>
  );
}
