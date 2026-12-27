import { canOpenGovernance } from "@dougbot/client/lib/governance";
import { can } from "@dougbot/client/lib/permissions";
import { Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";

const LazyMyUsage = lazy(() => import("@/components/PeopleUsage").then((m) => ({ default: m.MyUsage })));
const LazyPeopleTab = lazy(() => import("@/components/PeopleUsage").then((m) => ({ default: m.PeopleTab })));
const LazyCostBreakdownCard = lazy(() =>
  import("@/components/PlanUsage").then((m) => ({ default: m.CostBreakdownCard })),
);
const LazyWorkResultsCard = lazy(() =>
  import("@/components/WorkResultsCard").then((m) => ({ default: m.WorkResultsCard })),
);

/**
 * Equipe › Governança e uso (ADR 0148): Settings' Uso › Pessoas (ADR 0141) where the team is, the same component and
 * data (each person's use, the limits, what they do now); members see their own month. Settings keeps it too. Who may
 * open Governance (docs/adr/doug-0136-guardrails-and-governance.md) gets its link beside the usage one.
 */
export function TeamUsage() {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <section className="team-usage" aria-label={t("team.view.usage")}>
      <p className="team-usage__lead muted">
        {t("team.usage.lead")}{" "}
        <Link to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: "usage" }} className="ac-link">
          {t("team.usage.settings")}
          <Icon name="arrowRight" size={14} />
        </Link>
        {canOpenGovernance(org) && (
          <>
            {" · "}
            <Link
              to="/org/$orgId/settings/$section"
              params={{ orgId: org.id, section: "governance" }}
              className="ac-link"
            >
              {t("places.settings.entry.governance")}
              <Icon name="arrowRight" size={14} />
            </Link>
          </>
        )}
      </p>
      <Suspense fallback={<LoadingCards count={2} />}>
        {can(org, "view_usage") ? (
          <>
            <LazyCostBreakdownCard />
            <LazyWorkResultsCard key={org.id} />
            <LazyPeopleTab />
          </>
        ) : (
          <LazyMyUsage />
        )}
      </Suspense>
    </section>
  );
}
