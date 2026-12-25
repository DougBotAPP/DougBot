import { moveAttachment } from "@dougbot/client/lib/attachment-order";
import { formatBytes } from "@dougbot/client/lib/files";
import { type ComposerFile, ComposerFiles } from "@dougbot/ui";
import type { TFunction } from "i18next";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import type { PendingFile } from "@/hooks/useComposerFiles";

type UpdateFiles<T> = (update: (now: T[]) => T[]) => void;

/** The box treats the presence of its attachment slot as having files, so leave it empty when there are none. */
export function composerAttachments<T extends { key: string }>(
  t: TFunction,
  files: T[],
  setFiles: UpdateFiles<T>,
  describe: (file: T) => ComponentProps<typeof ComposerFile>,
  disabled = false,
) {
  const total = files.length;
  if (!total) return undefined;
  return (
    <ComposerFiles
      files={files.map((file) => ({ key: file.key, ...describe(file) }))}
      labels={{
        select: (name, position) => t("channel.fileOrder.select", { name, position, total }),
        position: (position) => t("channel.fileOrder.position", { position, total }),
        left: t("channel.fileOrder.left"),
        right: t("channel.fileOrder.right"),
      }}
      disabled={disabled}
      onMove={(key, by) => setFiles((now) => moveAttachment(now, key, by, (file) => file.key))}
    />
  );
}

/** Files that upload as soon as they are picked, in chat and on tasks. */
export function PendingAttachments({
  files,
  setFiles,
  retry,
  remove,
  disabled,
}: {
  files: PendingFile[];
  setFiles: UpdateFiles<PendingFile>;
  retry: (key: string) => void;
  remove: (key: string) => void;
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation();
  return composerAttachments(
    t,
    files,
    setFiles,
    (f) => ({
      name: f.name,
      icon: f.icon,
      preview: f.preview,
      detail: f.size > 0 ? formatBytes(i18n.language, f.size) : undefined,
      status: f.status,
      statusLabel:
        f.status === "uploading"
          ? t("channel.uploading")
          : f.status === "failed"
            ? t("channel.uploadFailed")
            : undefined,
      removeLabel: t("channel.removeFile", { name: f.name }),
      retryLabel: t("common.retry"),
      onRetry: f.file ? () => retry(f.key) : undefined,
      onRemove: () => remove(f.key),
    }),
    disabled,
  );
}
