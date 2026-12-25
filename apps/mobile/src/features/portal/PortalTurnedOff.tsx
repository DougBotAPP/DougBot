import { can } from "@dougbot/client/lib/permissions";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { Button, EmptyState } from "@/ui";
import { router } from "@/ui/navigation";

/**
 * Gestão turned off in this workspace (docs/adr/doug-0228-project-management-switch.md), for a link that still opens it:
 * the way to turn it on for who may, or who can for who may not. The web's `PortalTurnedOff`.
 */
export function PortalTurnedOff() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const configures = can(org, "configure");
  return (
    <EmptyState
      size="page"
      agent
      title={t("projectManagement.offTitle")}
      subtitle={t(configures ? "projectManagement.offText" : "projectManagement.offViewer")}
      action={
        configures ? (
          <Button
            variant="primary"
            label={t("projectManagement.openSettings")}
            onPress={() => router.push("/settings/general")}
          />
        ) : undefined
      }
    />
  );
}
