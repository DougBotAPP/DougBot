import type { ArtifactDetail } from "@dougbot/client";
import { useApproveDelivery, useDeliveryApprovals } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Chip } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import "./delivery-kit.css";

/** Whether a file's versions can be approved here: an uploaded or generated file, on a server that knows approvals. */
export function approvable(a: Pick<ArtifactDetail, "kind">, api: ReturnType<typeof useApi>) {
  return a.kind === "file" && Boolean(api.artifacts.approve);
}

/** "Aprovar" for the version shown: pressed once it is approved, pressed again takes it back. */
export function ApproveVersion({ artifact, compact = false }: { artifact: ArtifactDetail; compact?: boolean }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const approvals = useDeliveryApprovals(org.id, approvable(artifact, api) ? artifact.id : null);
  const approve = useApproveDelivery(org.id, artifact.id);
  if (!approvable(artifact, api)) return null;
  const version = artifact.shownVersion;
  const mine = approvals.data?.find((a) => a.version === version);
  const approved = Boolean(mine);
  const label = approved
    ? t("deliveryKit.unapproveVersion", { version })
    : artifact.version > 1
      ? t("deliveryKit.approveVersion", { version })
      : t("deliveryKit.approve");
  return (
    <Button
      size="sm"
      variant={approved ? "default" : "ghost"}
      icon={approved ? "checks" : "approve"}
      className={approved ? "delivery-approve delivery-approve--on" : "delivery-approve"}
      aria-pressed={approved}
      iconOnly={compact}
      aria-label={label}
      title={mine?.approvedBy ? t("deliveryKit.approvedBy", { name: mine.approvedBy.name }) : label}
      loading={approve.isPending}
      disabled={approvals.isLoading || approve.isPending}
      onClick={() =>
        approve.mutate(
          { version, approved: !approved },
          { onError: (err) => toast.show(errorText(t, err, i18n.language) || t("deliveryKit.approveFailed"), "error") },
        )
      }
    >
      {compact ? null : (
        <span className="artifact-action__label">
          {approved ? t("deliveryKit.approved") : t("deliveryKit.approve")}
        </span>
      )}
    </Button>
  );
}

/** The approved versions of a file, for its history: a chip beside each one. */
export function useApprovedVersions(artifact: ArtifactDetail): Set<number> {
  const { org } = useOrg();
  const api = useApi();
  const approvals = useDeliveryApprovals(org.id, approvable(artifact, api) ? artifact.id : null);
  return new Set((approvals.data ?? []).map((a) => a.version));
}

export function ApprovedChip() {
  const { t } = useTranslation();
  return (
    <Chip icon="approve" tone="done">
      {t("deliveryKit.approved")}
    </Chip>
  );
}
