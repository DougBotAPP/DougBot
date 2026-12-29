import type { ArtifactRef } from "@dougbot/client";
import { fileIcon, fitsUpload, MAX_UPLOAD_MB, previewKind } from "@dougbot/client/lib/files";
import type { IconName } from "@dougbot/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { objectUrls } from "@/components/artifacts/FileView";
import { PendingAttachments } from "@/components/ComposerAttachments";
import { useUploadFailed } from "@/components/Limits";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

const MAX_ATTACHMENTS = 10;

/** A file picked for the next comment: uploading, uploaded (with its Drive ref) or failed. */
export interface PendingFile {
  key: string;
  name: string;
  icon: IconName;
  size: number;
  /** An image's local thumbnail (an object URL, revoked when the file leaves the box). */
  preview?: string;
  status: "uploading" | "done" | "failed";
  ref?: ArtifactRef;
  file?: File;
}

/**
 * Files for a composer that isn't the chat (an issue comment): each one goes
 * to the Drive right away (in `channelId`, or the org's Drive), sending waits
 * for them. Gives the composer its `attachments` and `onFiles`.
 */
export function useComposerFiles(channelId: string | null, focus?: () => void) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const failed = useUploadFailed();
  const [files, setFilesState] = useState<PendingFile[]>([]);
  const filesRef = useRef<PendingFile[]>(files);
  const mounted = useRef(true);
  const previews = useRef(new Set<string>());
  const setFiles = (next: PendingFile[] | ((prev: PendingFile[]) => PendingFile[])) => {
    const resolved = typeof next === "function" ? next(filesRef.current) : next;
    filesRef.current = resolved;
    setFilesState(resolved);
  };
  const drop = (keep: (f: PendingFile) => boolean) => {
    const kept: PendingFile[] = [];
    for (const f of filesRef.current) {
      if (keep(f)) {
        kept.push(f);
        continue;
      }
      if (!f.preview) continue;
      objectUrls.revoke(f.preview);
      previews.current.delete(f.preview);
    }
    setFiles(kept);
  };
  useEffect(() => {
    mounted.current = true;
    const urls = previews.current;
    return () => {
      mounted.current = false;
      for (const url of urls) objectUrls.revoke(url);
      urls.clear();
    };
  }, []);
  const uploadOne = (key: string, file: File) => {
    const update = (patch: Partial<PendingFile>) => {
      if (!mounted.current || !filesRef.current.some((f) => f.key === key)) return;
      setFiles((prev) => prev.map((f) => (f.key === key ? { ...f, ...patch } : f)));
    };
    api.artifacts
      .upload(org.id, file, channelId ? { channelId } : {})
      .then((saved) => update({ status: "done", ref: { id: saved.id, version: saved.version, title: saved.title } }))
      .catch((error) => {
        if (!mounted.current || !filesRef.current.some((f) => f.key === key)) return;
        update({ status: "failed" });
        failed(error);
      });
  };
  const retry = (key: string) => {
    const target = filesRef.current.find((f) => f.key === key);
    if (!target?.file || target.status !== "failed") return;
    setFiles((prev) => prev.map((f) => (f.key === key ? { ...f, status: "uploading" } : f)));
    uploadOne(key, target.file);
  };
  const add = (list: File[]) => {
    const room = MAX_ATTACHMENTS - filesRef.current.length;
    if (list.length > room) toast.show(t("channel.tooManyFiles", { max: MAX_ATTACHMENTS }), "error");
    const entries: { key: string; file: File }[] = [];
    const added: PendingFile[] = [];
    for (const file of list.slice(0, Math.max(0, room))) {
      if (!fitsUpload(file)) {
        toast.show(t("files.tooLarge", { name: file.name, max: MAX_UPLOAD_MB }), "error");
        continue;
      }
      const key = `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const preview = previewKind(file.type) === "image" ? (objectUrls.create(file) ?? undefined) : undefined;
      if (preview) previews.current.add(preview);
      entries.push({ key, file });
      added.push({
        key,
        file,
        name: file.name,
        icon: fileIcon(file.name, file.type),
        size: file.size,
        preview,
        status: "uploading",
      });
    }
    if (added.length > 0) setFiles((prev) => [...prev, ...added]);
    const batchable =
      entries.length >= 2 &&
      Boolean(api.artifacts.uploadBatch) &&
      entries.every((e) => e.file.size <= 4 * 1024 * 1024) &&
      entries.reduce((sum, e) => sum + e.file.size, 0) <= 16 * 1024 * 1024;
    if (batchable && api.artifacts.uploadBatch) {
      api.artifacts
        .uploadBatch(
          org.id,
          entries.map((e) => e.file),
          channelId ? { channelId } : {},
        )
        .then(({ artifacts: saved }) => {
          if (!mounted.current) return;
          const byKey = new Map(
            entries
              .map((e, i) => [e.key, saved[i]] as const)
              .filter((pair): pair is [string, NonNullable<(typeof saved)[number]>] => Boolean(pair[1])),
          );
          if (!filesRef.current.some((f) => byKey.has(f.key))) return;
          setFiles((prev) =>
            prev.map((f) => {
              const s = byKey.get(f.key);
              return s ? { ...f, status: "done", ref: { id: s.id, version: s.version, title: s.title } } : f;
            }),
          );
        })
        .catch((error) => {
          if (!mounted.current) return;
          const keys = new Set(entries.map((e) => e.key));
          if (!filesRef.current.some((f) => keys.has(f.key))) return;
          setFiles((prev) => prev.map((f) => (keys.has(f.key) ? { ...f, status: "failed" } : f)));
          failed(error);
        });
    } else {
      for (const { key, file } of entries) uploadOne(key, file);
    }
    focus?.();
  };
  const attached = files.flatMap((f) => (f.status === "done" && f.ref ? [f.ref] : []));
  const remove = (key: string) => drop((x) => x.key !== key);
  return {
    attached,
    /** The files as they are now, for a box that draws them its own way (the new-issue form's grid). */
    items: files,
    remove,
    uploading: files.some((f) => f.status === "uploading"),
    failed: files.some((f) => f.status === "failed"),
    retry,
    onFiles: add,
    clear: () => drop(() => false),
    attachments:
      files.length > 0 ? (
        <PendingAttachments files={files} setFiles={setFiles} retry={retry} remove={remove} />
      ) : undefined,
  };
}
