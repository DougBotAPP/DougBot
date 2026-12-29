import type { ArchivedChannel } from "@dougbot/client";
import { useArchivedChannels } from "@dougbot/client";
import { formatShortDate } from "@dougbot/client/lib/format";
import { Button, Dialog, DialogBody, EmptyState, Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useRestoreChannel } from "@/components/entity-menus";
import { useOrg } from "@/components/org-context";

/** Lazy dialog body for `ArchivedChannelsDialog`, kept out of `Sidebar` until opened. */
export function ArchivedChannelsDialogBody({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const list = useArchivedChannels(org.id, true);
  const restore = useRestoreChannel();
  const channels = list.data ?? [];
  const back = (c: ArchivedChannel) => restore.run(c, onClose);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("channel.archivedTitle")}
      closeLabel={t("common.close")}
      width={460}
    >
      <DialogBody>
        {list.isSuccess && channels.length === 0 ? (
          <EmptyState size="panel" icon="archive" title={t("channel.archivedNone")} />
        ) : (
          <ul className="archived-channels" aria-label={t("channel.archivedTitle")}>
            {channels.map((c) => (
              <li key={c.id} className="archived-channels__row ac-mediarow ac-mediarow--row">
                <span className="ac-mediarow__face">
                  <Icon name={c.visibility === "private" ? "lock" : "channel"} size={16} />
                </span>
                <span className="ac-mediarow__head">
                  <b>#{c.name}</b>
                </span>
                <span className="ac-mediarow__body small muted">
                  {t("channel.archivedOn", { date: formatShortDate(i18n.language, c.archivedAt) })}
                </span>
                <span className="ac-mediarow__end">
                  <Button
                    size="sm"
                    icon="undo"
                    aria-label={t("channel.restoreName", { channel: c.name })}
                    disabled={restore.pending}
                    onClick={() => back(c)}
                  >
                    {t("channel.restore")}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </DialogBody>
    </Dialog>
  );
}
