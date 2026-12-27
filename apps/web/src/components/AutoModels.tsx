import { type ModelTier, useModels, useSettings } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { MODEL_TIERS } from "@dougbot/client/lib/providers";
import { Button, ProviderLogo, SettingRow } from "@dougbot/ui";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

const PROVIDER = "openrouter";
/** The choice that leaves a tier on its default. */
const DEFAULT = "";

const LazyAutoModelsDialog = lazy(() => import("./AutoModelsDialog").then((m) => ({ default: m.AutoModelsDialog })));

/**
 * "Modelos do Automático" on a workspace with an OpenRouter key: which of OpenRouter's models each size of task gets
 * (`autoModels.openrouter`, ADR 0087). A tier left on "Padrão" follows OpenRouter's good pick for it.
 */
export function AutoModelsRow() {
  const { org } = useOrg();
  if (!can(org, "configure")) return null;
  return <AutoModelsRowInner orgId={org.id} />;
}

function AutoModelsRowInner({ orgId }: { orgId: string }) {
  const { t } = useTranslation();
  const models = useModels();
  const settings = useSettings(orgId);
  const [chosen, setChosen] = useState<Record<ModelTier, string> | null>(null);
  const all = models.data?.models ?? [];
  const own = all.filter((m) => m.provider === PROVIDER);
  if (own.length === 0 || !settings.data) return null;
  const saved = settings.data.autoModels[PROVIDER] ?? {};
  const openDialog = () => {
    // A model OpenRouter stopped listing: the tier runs on its default, so it shows as the default.
    const start = Object.fromEntries(
      MODEL_TIERS.map((tier) => [tier, own.some((m) => m.id === saved[tier]) ? saved[tier] : DEFAULT]),
    ) as Record<ModelTier, string>;
    setChosen(start);
  };
  return (
    <>
      <SettingRow
        title={t("settings.autoModels.title")}
        hint={{
          name: t("common.about", { label: t("settings.autoModels.title") }),
          text: t("settings.autoModels.text"),
        }}
      >
        <Button size="sm" onClick={openDialog}>
          <ProviderLogo id={PROVIDER} size="xs" />
          {t("settings.autoModels.choose")}
        </Button>
      </SettingRow>
      {chosen !== null && (
        <Suspense fallback={null}>
          <LazyAutoModelsDialog
            orgId={orgId}
            own={own}
            saved={saved}
            chosen={chosen}
            onChange={setChosen}
            onClose={() => setChosen(null)}
          />
        </Suspense>
      )}
    </>
  );
}
