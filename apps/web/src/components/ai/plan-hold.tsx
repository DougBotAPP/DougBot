import { useAuthConfig, useComputerSetup } from "@dougbot/client";
import type { BillingHold } from "@dougbot/client/lib/billing";
import { computerEdition } from "@dougbot/client/lib/computer";
import { planHoldOf } from "@dougbot/client/lib/no-ai";
import { can } from "@dougbot/client/lib/permissions";
import { SettingNote } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { BillingLinkButton } from "@/components/BillingLinkButton";
import { useOrg } from "@/components/org-context";

/** The billing hold on this workspace that stops its plans (`planHoldOf`). */
export function usePlanHold() {
  const { org } = useOrg();
  return planHoldOf(computerEdition(useComputerSetup(org.id).data), org.standing);
}

/**
 * A plan a workspace with no DougBot plan in force can't use, in place of its steps: why, and the way to that
 * plan for whoever pays (anyone else reads who can). A hold stops the Model Gateway for keys too, so no key is offered
 * as a way around it.
 */
export function PlanHold({ hold }: { hold: BillingHold }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const billingUrl = useAuthConfig().data?.billingUrl;
  const canPay = can(org, "manage_billing") && Boolean(billingUrl);
  return (
    <>
      <SettingNote icon="alert">{t("connectAi.billing")}</SettingNote>
      {canPay ? (
        <span className="ac-acts">
          <BillingLinkButton orgId={org.id} from="hold" size="sm" variant="primary">
            {t(`standing.billing.cta.${hold}`)}
          </BillingLinkButton>
        </span>
      ) : (
        <SettingNote icon="lock">{t("standing.billing.askAdmin")}</SettingNote>
      )}
    </>
  );
}
