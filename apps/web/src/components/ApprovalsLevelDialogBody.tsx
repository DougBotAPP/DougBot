import type { ApprovalsLevel } from "@dougbot/client";
import { APPROVALS_LEVELS } from "@dougbot/client/lib/approvals-level";
import { Button, Dialog, DialogBody, Field, OptionList, Textarea } from "@dougbot/ui";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";

const NEVER_ASK_REASON_MAX = 1000;

export interface ApprovalsLevelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  description: string;
  value: ApprovalsLevel | null;
  saving: boolean;
  onChoose: (level: ApprovalsLevel, neverAskReason?: string) => void;
  askReason?: boolean;
  children?: ReactNode;
}

/** Lazy dialog body for `ApprovalsLevelDialog`, loaded only when a user opens the dialog. */
export function ApprovalsLevelDialogBody({
  open,
  onOpenChange,
  description,
  value,
  saving,
  onChoose,
  askReason = false,
  children,
}: ApprovalsLevelDialogProps) {
  const { t } = useTranslation();
  const title = t("approvalsLevel.title");
  const [why, setWhy] = useState<string | null>(null);
  const reasonId = useId();
  const reason = why?.trim() ?? "";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setWhy(null);
        onOpenChange(next);
      }}
      title={title}
      description={description}
      closeLabel={t("common.close")}
      width={480}
    >
      <DialogBody>
        <OptionList<ApprovalsLevel | "">
          aria-label={title}
          value={why !== null ? "never" : (value ?? "")}
          disabled={saving}
          onValueChange={(level) => {
            if (!level) return;
            if (level === "never" && askReason) {
              setWhy((w) => w ?? "");
              return;
            }
            setWhy(null);
            onChoose(level);
          }}
          options={APPROVALS_LEVELS.map((level) => ({
            value: level,
            title: t(`approvalsLevel.${level}.title`),
            description: t(`approvalsLevel.${level}.text`),
          }))}
        />
        {why !== null && (
          <form
            className="ac-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (reason) onChoose("never", reason);
            }}
          >
            <Field
              label={t("aiGov.neverAsk.reason")}
              id={reasonId}
              hint={{ name: t("aiGov.neverAsk.reason"), text: t("aiGov.neverAsk.reasonHint") }}
            >
              <Textarea
                id={reasonId}
                value={why}
                maxLength={NEVER_ASK_REASON_MAX}
                onChange={(e) => setWhy(e.target.value)}
                placeholder={t("aiGov.neverAsk.reasonPlaceholder")}
                rows={3}
              />
            </Field>
            <div className="ac-acts">
              <Button type="submit" variant="primary" disabled={!reason || saving}>
                {t("aiGov.neverAsk.save")}
              </Button>
            </div>
          </form>
        )}
        {children}
      </DialogBody>
    </Dialog>
  );
}
