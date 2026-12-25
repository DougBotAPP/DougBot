import { useSettings, useUpdateSettings } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { Card, CardHeader, Switch } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

/**
 * Configurações › Geral: Gestão de projetos on or off for the workspace
 * (docs/adr/doug-0228-project-management-switch.md), on by default. Read and changed by who configures the workspace.
 */
export function ProjectManagementCard() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const settings = useSettings(org.id).data;
  const update = useUpdateSettings(org.id);
  const toast = useToast();
  // An older server, which can't turn it off, doesn't say.
  if (!can(org, "configure") || settings?.projectManagement === undefined) return null;
  const title = t("projectManagement.title");
  return (
    <Card aria-labelledby="sec-project-management">
      <CardHeader
        id="sec-project-management"
        icon="approve"
        title={title}
        hint={{ name: t("common.about", { label: title }), text: t("projectManagement.help") }}
      />
      <div className="settings-rows">
        <div className="settings-row ac-actrow">
          <div className="settings-row__text ac-actrow__text">
            <label className="settings-row__label" htmlFor="set-project-management">
              {t("projectManagement.switch")}
            </label>
          </div>
          <div className="settings-row__control">
            <Switch
              id="set-project-management"
              checked={settings.projectManagement}
              onCheckedChange={(projectManagement) =>
                update.mutate(
                  { projectManagement },
                  { onError: () => toast.show(t("projectManagement.failed"), "error") },
                )
              }
              disabled={update.isPending}
            />
          </div>
        </div>
      </div>
    </Card>
  );
}
