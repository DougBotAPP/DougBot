import type { ControlConfig, ControlConfigPatch } from "@dougbot/adapters/runner-control";
import { Button, Segmented } from "@dougbot/ui";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHost, useSnapshot, useStore } from "../../app";
import type { Platform } from "../../control/platform";
import { orgName, pairedHomes } from "../../control/store";
import { OrgTile, Stepper } from "../../ui/bits";
import { CardTitle, hintFor, PrefCard, PrefHead, PrefRow } from "../../ui/settings";
import { useToast } from "../../ui/Toast";
import { shortPath } from "../../ui/time";

type RunnerLimits = Required<Omit<ControlConfigPatch, "name" | "keepAwakeOnAc">>;

const LINUX_LIMITS: RunnerLimits = {
  maxConcurrentTasks: 3,
  taskMaxSeconds: 4 * 3600,
  brainMaxProcesses: 2,
  brainIdleMinutes: 20,
};

const DEFAULT_LIMITS: RunnerLimits = {
  maxConcurrentTasks: 3,
  taskMaxSeconds: 4 * 3600,
  brainMaxProcesses: 1,
  brainIdleMinutes: 3,
};

/**
 * The runner's defaults (the same numbers `agentes-runner`'s `DEFAULT_LIMITS` uses when the config has none): on
 * Linux, where it reads free memory and closes idle conversations for a turn that needs room, they stay open longer.
 */
export const defaultLimits = (platform: Platform): RunnerLimits =>
  platform === "linux" ? LINUX_LIMITS : DEFAULT_LIMITS;

const TASK_MAX = ["3600", "14400", "28800"] as const;
const LINUX_IDLE = ["3", "10", "20", "30"] as const;
const DEFAULT_IDLE = ["3", "5", "10", "30"] as const;
const idleChoices = (platform: Platform) => (platform === "linux" ? LINUX_IDLE : DEFAULT_IDLE);

export function Advanced() {
  const { t } = useTranslation();
  const host = useHost();
  const store = useStore();
  const snap = useSnapshot();
  const toast = useToast();
  const homes = pairedHomes(snap);
  const first = homes[0]?.homeId;
  const [config, setConfig] = useState<ControlConfig | null>(null);

  useEffect(() => {
    if (!first) return;
    let live = true;
    store
      .request(first, { type: "config.get" })
      .then((c) => live && setConfig(c))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [store, first]);

  const defaults = defaultLimits(host.platform);
  const idle = idleChoices(host.platform);
  const limits = { ...defaults, ...(config ?? {}) };
  const taskMaxOptions = useMemo(
    () =>
      TASK_MAX.map((s) => ({
        value: s as string,
        label: t("desktop.common.hours", { count: Number(s) / 3600 }),
      })),
    [t],
  );
  const idleOptions = useMemo(
    () =>
      idle.map((m) => ({
        value: m as string,
        label: t("desktop.common.minutes", { count: Number(m) }),
      })),
    [t, idle],
  );

  // Limits apply to each organization: the same numbers go to every one.
  const change = async (patch: ControlConfigPatch, done?: string) => {
    setConfig((c) => (c ? { ...c, ...patch } : c));
    try {
      await store.requestAll({ type: "config.set", patch });
      if (done) toast(done);
    } catch {
      toast(t("desktop.common.error"), "alert");
    }
  };

  const disabled = homes.length === 0;
  return (
    <>
      <PrefHead
        title={t("desktop.prefs.advanced.title")}
        lead={t("desktop.prefs.advanced.lead")}
        action={
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => void change(defaults, t("desktop.prefs.advanced.defaultsDone"))}
          >
            {t("desktop.prefs.advanced.defaults")}
          </Button>
        }
      />

      <CardTitle>{t("desktop.prefs.advanced.longJobs")}</CardTitle>
      <PrefCard>
        <PrefRow
          title={t("desktop.prefs.advanced.concurrent")}
          hint={hintFor(t, t("desktop.prefs.advanced.concurrent"), t("desktop.prefs.advanced.concurrentDesc"))}
          end={
            <Stepper
              label={t("desktop.prefs.advanced.concurrent")}
              value={limits.maxConcurrentTasks}
              min={1}
              max={8}
              onChange={(v) => void change({ maxConcurrentTasks: v })}
            />
          }
        />
        <PrefRow
          title={t("desktop.prefs.advanced.maxTime")}
          hint={hintFor(t, t("desktop.prefs.advanced.maxTime"), t("desktop.prefs.advanced.maxTimeDesc"))}
          end={
            <Segmented
              size="sm"
              label={t("desktop.prefs.advanced.maxTime")}
              value={
                (TASK_MAX as readonly string[]).includes(String(limits.taskMaxSeconds))
                  ? String(limits.taskMaxSeconds)
                  : ""
              }
              onValueChange={(v) => void change({ taskMaxSeconds: Number(v) })}
              options={taskMaxOptions}
            />
          }
        />
      </PrefCard>

      <CardTitle>{t("desktop.prefs.advanced.claude")}</CardTitle>
      <PrefCard>
        <PrefRow
          title={t("desktop.prefs.advanced.brainMax")}
          hint={hintFor(t, t("desktop.prefs.advanced.brainMax"), t("desktop.prefs.advanced.brainMaxDesc"))}
          end={
            <Stepper
              label={t("desktop.prefs.advanced.brainMax")}
              value={limits.brainMaxProcesses}
              min={1}
              max={8}
              onChange={(v) => void change({ brainMaxProcesses: v })}
            />
          }
        />
        <PrefRow
          title={t("desktop.prefs.advanced.brainIdle")}
          end={
            <Segmented
              size="sm"
              label={t("desktop.prefs.advanced.brainIdle")}
              value={
                (idle as readonly string[]).includes(String(limits.brainIdleMinutes))
                  ? String(limits.brainIdleMinutes)
                  : ""
              }
              onValueChange={(v) => void change({ brainIdleMinutes: Number(v) })}
              options={idleOptions}
            />
          }
        />
      </PrefCard>

      <CardTitle hint={hintFor(t, t("desktop.prefs.advanced.folder"), t("desktop.prefs.advanced.folderDesc"))}>
        {t("desktop.prefs.advanced.folder")}
      </CardTitle>
      <PrefCard>
        {homes.map((h) => (
          <PrefRow
            key={h.homeId}
            lead={<OrgTile logo={h.logo} size="md" />}
            title={orgName(h)}
            desc={h.status?.workspace && <span className="dk-path">{shortPath(h.status.workspace)}</span>}
            end={
              h.status?.workspace ? (
                <Button size="sm" variant="ghost" onClick={() => void host.revealFolder(h.status?.workspace ?? "")}>
                  {t("desktop.common.open")}
                </Button>
              ) : undefined
            }
          />
        ))}
      </PrefCard>
    </>
  );
}
