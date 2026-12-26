import { Card } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { BillingLinkButton } from "@/components/BillingLinkButton";
import { BillingMeters } from "@/components/Limits";
import { useOrg } from "@/components/org-context";

/**
 * Plano e cobrança (ADR 0079): people and files against the plan's limits; the plan, card and invoices live on the
 * billing service, opened signed in.
 */
export function BillingSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <Card aria-label={t("settings.section.billing")}>
      <BillingMeters />
      <div className="ac-acts">
        <BillingLinkButton orgId={org.id} from="settings" variant="primary" icon="external">
          {t("billing.open")}
        </BillingLinkButton>
      </div>
    </Card>
  );
}
