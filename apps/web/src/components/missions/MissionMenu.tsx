import type { Mission, MissionControl } from "@dougbot/client";
import { useMissionControl } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { isOpenMission } from "@dougbot/client/lib/missions";
import { Button, Menu, MenuItem, MenuSeparator } from "@dougbot/ui";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

const CloseMissionDialog = lazy(() => import("./MissionDialogs").then((m) => ({ default: m.CloseMissionDialog })));
const ShareMissionDialog = lazy(() => import("./MissionDialogs").then((m) => ({ default: m.ShareMissionDialog })));
const MissionSettingsDialog = lazy(() =>
  import("./MissionSettings").then((m) => ({ default: m.MissionSettingsDialog })),
);

/** What a mission's menu opens. */
export type MissionDialog = "share" | "close" | "settings";

/** Pauses, resumes or stops a mission and says so, a stop with its way back. */
export function useMissionControls(m: Mission) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const control = useMissionControl(org.id);
  const act = (action: MissionControl): void =>
    control.mutate(
      { missionId: m.id, action },
      {
        onSuccess: (out) => {
          if (action === "stop") {
            toast.show(t("missions.toast.stopped", { count: out.canceledTasks ?? 0 }), "info", {
              label: t("missions.actions.resume"),
              run: () => act("resume"),
            });
          } else toast.show(t(`missions.toast.${action}`));
        },
        onError: (error) => toast.show(errorText(t, error), "error"),
      },
    );
  return { act, pending: control.isPending };
}

/** A mission's "…": pause, resume, stop, share, close and its settings, wherever the mission is the page's subject. */
export function MissionMenu({ mission: m, onDialog }: { mission: Mission; onDialog: (dialog: MissionDialog) => void }) {
  const { t } = useTranslation();
  const { act } = useMissionControls(m);
  const open = isOpenMission(m);
  const menu = open && (m.canAct || m.canManage);
  return (
    <Menu
      align="end"
      label={t("missions.menu.label")}
      trigger={<Button size="sm" variant="ghost" iconOnly icon="more" aria-label={t("missions.pinned.more")} />}
    >
      {/* Actions only, each saying what it does; the settings are in their own dialog. */}
      {menu && m.canAct && (m.status === "active" || m.status === "awaiting_close") && (
        <MenuItem icon="pause" description={t("missions.menu.pauseHint")} onSelect={() => act("pause")}>
          {t("missions.menu.pause")}
        </MenuItem>
      )}
      {menu && m.canAct && m.status === "paused" && (
        <MenuItem icon="play" description={t("missions.menu.resumeHint")} onSelect={() => act("resume")}>
          {t("missions.menu.resume")}
        </MenuItem>
      )}
      {menu && m.canAct && m.status !== "proposed" && (
        <MenuItem icon="stop" description={t("missions.menu.stopHint")} onSelect={() => act("stop")}>
          {t("missions.menu.stop")}
        </MenuItem>
      )}
      <MenuItem icon="members" description={t("missions.menu.shareHint")} onSelect={() => onDialog("share")}>
        {t("missions.menu.share")}
      </MenuItem>
      {open && m.canManage && (
        <MenuItem icon="archive" danger description={t("missions.menu.closeHint")} onSelect={() => onDialog("close")}>
          {t("missions.menu.close")}
        </MenuItem>
      )}
      {open && (
        <>
          <MenuSeparator />
          <MenuItem
            icon="settings"
            hint={t(`missions.commandApproval.${m.commandApproval}` as const)}
            onSelect={() => onDialog("settings")}
          >
            {t("missions.menu.settings")}
          </MenuItem>
        </>
      )}
    </Menu>
  );
}

/** The dialogs `MissionMenu` opens, loaded only when opened. */
export function MissionDialogs({
  mission: m,
  dialog,
  onDialog,
}: {
  mission: Mission;
  dialog: string | null;
  onDialog: (dialog: MissionDialog | null) => void;
}) {
  if (dialog !== "share" && dialog !== "close" && dialog !== "settings") return null;
  return (
    <Suspense fallback={null}>
      {dialog === "share" && <ShareMissionDialog mission={m} open onOpenChange={(o) => onDialog(o ? "share" : null)} />}
      {dialog === "close" && m.canManage && (
        <CloseMissionDialog mission={m} open onOpenChange={(o) => onDialog(o ? "close" : null)} />
      )}
      {dialog === "settings" && (
        <MissionSettingsDialog mission={m} open onOpenChange={(o) => onDialog(o ? "settings" : null)} />
      )}
    </Suspense>
  );
}
