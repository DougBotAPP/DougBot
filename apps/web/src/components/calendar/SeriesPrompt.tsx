import type { SeriesScope } from "@dougbot/client";
import { Button, Dialog, DialogBody, DialogFooter } from "@dougbot/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

interface SeriesPromptProps {
  open: boolean;
  action: "edit" | "delete";
  onPick: (scope: SeriesScope) => void;
  onCancel: () => void;
}

/** "Só este / Este e os próximos / Todos" for an edit (or delete) of a recurring event. */
export function SeriesPrompt(props: SeriesPromptProps) {
  const [everOpened, setEverOpened] = useState(false);
  useEffect(() => {
    if (props.open) setEverOpened(true);
  }, [props.open]);
  if (!everOpened && !props.open) return null;
  return <SeriesPromptInner {...props} />;
}

function SeriesPromptInner({ open, action, onPick, onCancel }: SeriesPromptProps) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onCancel()}
      title={action === "edit" ? t("calendar.series.editTitle") : t("calendar.series.deleteTitle")}
      description={t("calendar.series.body")}
      closeLabel={t("common.close")}
      width={420}
    >
      <DialogBody className="cal-series">
        {(["this", "following", "all"] as const).map((scope) => (
          <Button key={scope} variant={scope === "this" ? "primary" : "default"} onClick={() => onPick(scope)}>
            {t(`calendar.series.${scope}`)}
          </Button>
        ))}
      </DialogBody>
      <DialogFooter>
        <Button onClick={onCancel}>{t("common.cancel")}</Button>
      </DialogFooter>
    </Dialog>
  );
}
