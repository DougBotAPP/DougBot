import type { ArtifactDetail } from "@dougbot/client";
import { useApproveDelivery, useApprovedDeliveries, useDeliveryApprovals } from "@dougbot/client";
import { approvedKit, kitArchiveName } from "@dougbot/client/lib/delivery-kit";
import { errorText } from "@dougbot/client/lib/errors";
import { ZIP_LIMITS, type ZipFile, zipStore } from "@dougbot/client/lib/zip-store";
import { Button, Chip, MenuItem, MenuSeparator } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { fileSaver } from "./fileSaver";
import "./delivery-kit.css";

/*
 * The delivery kit on the web and the desktop (docs/adr/doug-0195-delivery-kit.md): approve the version shown, see
 * which versions are approved, and take every approved version of a conversation home as one ZIP, in delivery order.
 */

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

/**
 * "Baixar os N aprovados": every approved version of the conversation's deliveries, fetched in order and saved as one
 * ZIP whose folder is the conversation's name, each file numbered and named (`approvedKit`). Past the ZIP's limits the
 * files are saved one by one, in the same order. `count` is 0 while nothing is approved: nothing shows then.
 */
export function useDeliveryKit(channelId: string) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const kit = useApprovedDeliveries(org.id, channelId);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const items = kit.data?.items ?? [];

  const run = async () => {
    if (progress || items.length === 0) return;
    const { folder, files } = approvedKit(items, {
      folder: kit.data?.conversation ?? t("deliveryKit.folder"),
      fallback: t("deliveryKit.fallbackName"),
    });
    const bytes = files.reduce((n, f) => n + f.item.size, 0);
    // Past what one ZIP written here holds: one by one, in order, each under its own name.
    if (bytes > ZIP_LIMITS.bytes || files.length > ZIP_LIMITS.files) {
      toast.show(t("deliveryKit.tooLarge"), "info");
      for (const f of files) {
        fileSaver.save(
          api.artifacts.fileUrl(org.id, f.item.artifactId, { version: f.item.version, name: f.name }),
          f.name,
        );
        await new Promise((r) => setTimeout(r, 400));
      }
      return;
    }
    setProgress({ done: 0, total: files.length });
    // Said at once: from a menu, the button that counts is gone with the menu.
    toast.show(t("deliveryKit.preparing", { done: 0, total: files.length }), "info");
    const zipped: ZipFile[] = [];
    let failed = 0;
    try {
      for (const f of files) {
        try {
          const blob = await api.artifacts.fileBlob(org.id, f.item.artifactId, f.item.version);
          zipped.push({
            path: f.path,
            data: new Uint8Array(await blob.arrayBuffer()),
            modified: new Date(f.item.deliveredAt),
          });
        } catch {
          failed++;
        }
        setProgress({ done: zipped.length + failed, total: files.length });
      }
    } finally {
      setProgress(null);
    }
    if (zipped.length === 0) {
      toast.show(t("deliveryKit.failed"), "error");
      return;
    }
    const zip = zipStore(zipped);
    const url = URL.createObjectURL(new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
    fileSaver.save(url, kitArchiveName(folder));
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    if (failed > 0) toast.show(t("deliveryKit.partial", { failed, total: files.length }), "error");
    else toast.show(t("deliveryKit.saved", { count: zipped.length }));
  };

  return { count: items.length, progress, run };
}

/** The kit as a button (a files panel, a review). */
export function DeliveryKitButton({ channelId, size = "sm" }: { channelId: string; size?: "sm" | "md" }) {
  const { t } = useTranslation();
  const kit = useDeliveryKit(channelId);
  if (kit.count === 0) return null;
  const busy = kit.progress !== null;
  return (
    <Button
      size={size}
      variant="default"
      icon="archive"
      className="delivery-kit"
      loading={busy}
      disabled={busy}
      title={t("deliveryKit.order")}
      aria-live="polite"
      onClick={() => void kit.run()}
    >
      {kit.progress
        ? t("deliveryKit.preparing", { done: kit.progress.done, total: kit.progress.total })
        : t("deliveryKit.downloadCount", { count: kit.count })}
    </Button>
  );
}

/** The kit in a conversation's "···": after a line, only while something is approved. */
export function DeliveryKitMenuItem({ channelId, separated = true }: { channelId: string; separated?: boolean }) {
  const { t } = useTranslation();
  const kit = useDeliveryKit(channelId);
  if (kit.count === 0) return null;
  return (
    <>
      {separated && <MenuSeparator />}
      <MenuItem icon="archive" disabled={kit.progress !== null} onSelect={() => void kit.run()}>
        {kit.progress
          ? t("deliveryKit.preparing", { done: kit.progress.done, total: kit.progress.total })
          : t("deliveryKit.downloadCount", { count: kit.count })}
      </MenuItem>
    </>
  );
}
