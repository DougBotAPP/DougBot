import { useApprovedDeliveries } from "@dougbot/client";
import { approvedKit, kitArchiveName } from "@dougbot/client/lib/delivery-kit";
import { type ZipFile, ZipLimitError, zipLimit, zipStore } from "@dougbot/client/lib/zip-store";
import { MenuItem, MenuSeparator } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { fileSaver, saveSpaced } from "./fileSaver";
import "./delivery-kit.css";

/*
 * The delivery kit on the web and the desktop (docs/adr/doug-0195-delivery-kit.md): take every approved version of a
 * conversation home as one ZIP, in delivery order. Per-version approval controls live in `DeliveryApproval.tsx` so the
 * artifact viewer does not pull the conversation chunk.
 */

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
    const oneByOne = () => {
      toast.show(t("deliveryKit.tooLarge"), "info");
      return saveSpaced(files, (f) =>
        fileSaver.save(
          api.artifacts.fileUrl(org.id, f.item.artifactId, { version: f.item.version, name: f.name }),
          f.name,
        ),
      );
    };
    // Past what one ZIP written here holds: one by one, in order, each under its own name.
    if (zipLimit(files.map((f) => ({ path: f.path, size: f.item.size })))) return oneByOne();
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
    let zip: Uint8Array;
    try {
      zip = zipStore(zipped);
    } catch (err) {
      // The bytes that came passed what was listed, or the browser has no room for the whole archive at once.
      if (err instanceof ZipLimitError || err instanceof RangeError) return oneByOne();
      throw err;
    }
    const url = URL.createObjectURL(new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
    fileSaver.save(url, kitArchiveName(folder));
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    if (failed > 0) toast.show(t("deliveryKit.partial", { failed, total: files.length }), "error");
    else toast.show(t("deliveryKit.saved", { count: zipped.length }));
  };

  return { count: items.length, progress, run };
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
