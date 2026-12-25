import type { Artifact } from "@dougbot/client";
import { isPrivateArtifact } from "@dougbot/client/lib/drive";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import { Button, Dialog, DialogBody, DialogFooter, Icon, ListRow } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { artifactLink, useAuthorName } from "@/components/artifacts/ArtifactViewer";
import { useFileShare } from "@/components/artifacts/ShareDialog";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { itemIcon } from "./DriveItems";

/** Re-read access from the selection after each visit to Compartilhar. Only explicit confirmation copies the batch. */
export function DriveCopyLinks({ picked }: { picked: Artifact[] }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const authorName = useAuthorName();
  const share = useFileShare();
  const toast = useToast();
  const [review, setReview] = useState(false);
  const [copying, setCopying] = useState(false);
  const restricted = picked.filter(isPrivateArtifact);
  const access = (file: Artifact) => {
    if (file.sharing?.mode === "people") return t("drive.specificAccess");
    if (file.audience.kind !== "workspace") return t("share.conversation");
    return file.createdBy.type === "person" && file.createdBy.id === me.user.id
      ? t("share.onlyYou")
      : t("share.onlyMaker", { name: authorName(file.createdBy) });
  };
  const copy = async () => {
    setCopying(true);
    try {
      await navigator.clipboard.writeText(
        picked.map((a) => artifactLink(window.location.origin, org.id, a.id)).join("\n"),
      );
      setReview(false);
      toast.show(t("drive.linksCopied", { count: picked.length }));
    } catch {
      toast.show(t("drive.linksFailed"), "error");
    } finally {
      setCopying(false);
    }
  };
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon="link"
        aria-haspopup={restricted.length ? "dialog" : undefined}
        disabled={copying}
        onClick={() => (restricted.length ? setReview(true) : void copy())}
      >
        <span className="drive-selbar__label">{t("drive.copyLinks")}</span>
      </Button>
      {review && (
        <Dialog
          open
          onOpenChange={setReview}
          title={
            restricted.length
              ? t("drive.restrictedLinks", { count: restricted.length })
              : t(modeKey(org, "share.everyone"))
          }
          subtitle={t("drive.selected", { count: picked.length })}
          description={t("drive.keepAccess")}
          closeLabel={t("common.close")}
          width={480}
        >
          {restricted.length > 0 && (
            <DialogBody>
              <div>
                <h3 className="ac-eyebrow">{t("drive.reviewAccess")}</h3>
                {restricted.map((file) => (
                  <ListRow
                    key={file.id}
                    lead={<Icon name={itemIcon(file)} size={16} />}
                    title={file.title}
                    meta={access(file)}
                    trailing={<Icon name="chevronRight" size={16} />}
                    aria-haspopup="dialog"
                    disabled={copying}
                    onClick={() => share.open(file)}
                  />
                ))}
              </div>
            </DialogBody>
          )}
          <DialogFooter>
            <Button disabled={copying} onClick={() => setReview(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" icon="link" loading={copying} onClick={() => void copy()}>
              {t("drive.copyLinks")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {share.dialog}
    </>
  );
}
