import { useSettings, useUpdateSettings } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { GroupedHeader, GroupedList, GroupedRow, useToast } from "@/ui";
import { Gap } from "./parts";

/**
 * Geral: Gestão de projetos on or off for the workspace (docs/adr/doug-0228-project-management-switch.md), the web's
 * card in Configurações › Geral on the phone.
 */
export function ProjectManagementSection() {
  const { t } = useTranslation();
  const toast = useToast();
  const { orgId, org } = useOrg();
  const settings = useSettings(orgId).data;
  const update = useUpdateSettings(orgId);
  // An older server, which can't turn it off, doesn't say.
  if (!can(org, "configure") || settings?.projectManagement === undefined) return null;
  const on = (update.isPending ? update.variables?.projectManagement : undefined) ?? settings.projectManagement;
  const title = t("projectManagement.title");
  return (
    <>
      <Gap />
      <GroupedHeader hint={{ name: t("common.about", { label: title }), text: t("projectManagement.help") }}>
        {title}
      </GroupedHeader>
      <GroupedList>
        <GroupedRow
          icon="check"
          label={t("projectManagement.switch")}
          labelLines={0}
          toggle={on}
          disabled={update.isPending}
          onPress={() =>
            update.mutate(
              { projectManagement: !on },
              { onError: () => toast({ title: t("projectManagement.failed"), icon: "x" }) },
            )
          }
        />
      </GroupedList>
    </>
  );
}
