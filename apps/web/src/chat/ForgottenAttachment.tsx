import type { RecallItem } from "@dougbot/client/lib/attach-recall";
import type { ForgottenKind } from "@dougbot/client/lib/forgotten-attachment";
import { Button, Dialog, DialogBody, Icon } from "@dougbot/ui";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import "./attach-recall.css";

/** At most this many of the conversation's files offered in the question. */
const FILES_OFFERED = 3;

/**
 * The message speaks of a file it doesn't carry (`@dougbot/client/lib/forgotten-attachment`): before it goes, a
 * choice of a file from this computer (the browser's own picker: nothing is read without the person's pick), one of
 * this conversation's latest files, or sending it as it is. Closing keeps the draft as it was.
 */
export function ForgottenAttachment({
  kind,
  files,
  onFiles,
  onFile,
  onSendAnyway,
  onClose,
}: {
  kind: ForgottenKind | null;
  /** This conversation's files, newest first (`useAttachRecall().files`). */
  files: readonly RecallItem[];
  onFiles: (files: File[]) => void;
  onFile: (file: NonNullable<RecallItem["file"]>) => void;
  onSendAnyway: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const pick = useRef<HTMLButtonElement>(null);
  const accept = kind === "photo" ? "image/*" : kind === "video" ? "video/*" : undefined;
  const offered = files
    .filter((f) => f.file && (kind === "photo" ? f.kind === "photo" : kind === "video" ? f.kind === "video" : true))
    .slice(0, FILES_OFFERED);
  return (
    <Dialog
      open={kind !== null}
      onOpenChange={(open) => !open && onClose()}
      title={kind ? t(`attachRecall.forgotten.title.${kind}`) : ""}
      description={t("attachRecall.forgotten.body")}
      closeLabel={t("attachRecall.forgotten.keep")}
      width={440}
      initialFocus={pick}
    >
      <DialogBody>
        <div className="forgotten-attach">
          {offered.length > 0 && (
            <div className="forgotten-attach__files">
              <span className="forgotten-attach__files-head">{t("attachRecall.forgotten.fromHere")}</span>
              {offered.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="forgotten-attach__file"
                  onClick={() => item.file && onFile(item.file)}
                >
                  <span className={`attach-recall__mark attach-recall__mark--${item.kind}`} aria-hidden="true">
                    <Icon name={item.kind === "photo" ? "image" : item.kind === "video" ? "video" : "file"} size={16} />
                  </span>
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          )}
          <input
            ref={input}
            type="file"
            hidden
            multiple
            tabIndex={-1}
            accept={accept}
            aria-label={t("attachRecall.forgotten.pick")}
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (picked.length > 0) onFiles(picked);
            }}
          />
          <div className="forgotten-attach__actions">
            <Button variant="ghost" onClick={onSendAnyway}>
              {t("attachRecall.forgotten.sendAnyway")}
            </Button>
            <Button ref={pick} variant="primary" icon="attach" onClick={() => input.current?.click()}>
              {t("attachRecall.forgotten.pick")}
            </Button>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  );
}
