import { type ModelTier, type useModels, useUpdateSettings } from "@dougbot/client";
import { MODEL_TIERS, nearestTier } from "@dougbot/client/lib/providers";
import { Button, Dialog, DialogBody, DialogFooter, Field, Locked, ProviderLogo } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { ModelSelect, modelOptions } from "@/components/AgentFields";
import { useToast } from "@/lib/toast";

const PROVIDER = "openrouter";
const DEFAULT = "";

type ModelList = NonNullable<ReturnType<typeof useModels>["data"]>["models"];

/** Lazy dialog for `AutoModelsRow`, keeping `AgentFields` out of `SettingsPage` until opened. */
export function AutoModelsDialog({
  orgId,
  own,
  saved,
  chosen,
  onChange,
  onClose,
}: {
  orgId: string;
  own: ModelList;
  saved: Partial<Record<ModelTier, string>>;
  chosen: Record<ModelTier, string>;
  onChange: (updater: (cur: Record<ModelTier, string> | null) => Record<ModelTier, string> | null) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const update = useUpdateSettings(orgId);
  const toast = useToast();
  const options = modelOptions(t, i18n.language, [[PROVIDER, own.map((model) => ({ model, available: true }))]]);
  const save = () => {
    // Only the tiers that changed: one left alone is never refused for a model gone from the list.
    const changed = MODEL_TIERS.filter((tier) => (chosen[tier] || undefined) !== saved[tier]);
    const tiers = Object.fromEntries(changed.map((tier) => [tier, chosen[tier] || null]));
    update.mutate(
      { autoModels: { [PROVIDER]: tiers } },
      {
        onSuccess: () => {
          toast.show(t("settings.autoModels.saved"));
          onClose();
        },
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("settings.autoModels.title")}
      description={t("settings.autoModels.text")}
      closeLabel={t("common.close")}
      width={520}
    >
      <Locked when={update.isPending}>
        <DialogBody>
          {MODEL_TIERS.map((tier) => {
            const fallback = nearestTier(own, tier, (m) => m.tier);
            return (
              <Field key={tier} label={t(`settings.autoModels.${tier}`)} id={`auto-model-${tier}`}>
                <ModelSelect
                  value={chosen[tier] ?? DEFAULT}
                  onChange={(model) => onChange((c) => c && { ...c, [tier]: model })}
                  options={[
                    {
                      value: DEFAULT,
                      label: fallback
                        ? t("settings.autoModels.default", { model: fallback.label })
                        : t("brain.auto.label"),
                      leading: <ProviderLogo id={PROVIDER} size="sm" />,
                    },
                    ...options,
                  ]}
                />
              </Field>
            );
          })}
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" loading={update.isPending} onClick={save}>
          {t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
