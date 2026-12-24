import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import * as DocumentPicker from "expo-document-picker";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/ui";
import { FILE_PART_MAX_BYTES, filePart } from "../review/media";
import { useOrgId } from "../shared/hooks";

/**
 * "Enviar arquivo" on the Drive: the system's file picker, then the file into the Drive, with no conversation, and
 * into the folder open (`folderId`; null: the top).
 */
export function useDriveUpload(folderId: string | null, onSaved: () => unknown) {
  const { t } = useTranslation();
  const api = useApi();
  const orgId = useOrgId();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const pick = async () => {
    const res = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
    const a = res.canceled ? null : res.assets[0];
    if (!a) return;
    setBusy(true);
    try {
      // Expo's fetch refuses React Native's `{ uri }` part: the part reads its bytes (`filePart`).
      const file = filePart(a.uri, a.name, a.mimeType ?? "application/octet-stream");
      const saved = await api.artifacts.upload(orgId, file as unknown as Parameters<typeof api.artifacts.upload>[1]);
      try {
        if (folderId) await api.artifacts.file(orgId, [saved.id], folderId);
        toast({ title: t("files.uploaded", { name: saved.title }), icon: "check" });
      } finally {
        // Sent all the same when it couldn't be filed: it is at the top of the Drive.
        await onSaved();
      }
    } catch (e) {
      toast({ title: errorText(t, e, undefined, { maxMb: FILE_PART_MAX_BYTES / 1024 / 1024 }), icon: "x" });
    } finally {
      setBusy(false);
    }
  };
  return { busy, pick: () => void pick() };
}
