import { useGovernanceOverview } from "@dougbot/client";
import { Card, TabPanel, Tabs } from "@dougbot/ui";
import { useSearch } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { SETTING_PARAM } from "@/components/settings/setting-landing";
import { useOpenParam } from "@/lib/open-param";
import { OverviewTab, RecentEvents } from "./OverviewTab";
import "./governance.css";

const LazyAuditSection = lazy(() => import("@/components/Audit").then((m) => ({ default: m.AuditSection })));
const LazyAccessAndLimitsTab = lazy(() =>
  import("./AccessAndLimitsTab").then((m) => ({ default: m.AccessAndLimitsTab })),
);
const LazyApprovalsTab = lazy(() => import("./ApprovalsTab").then((m) => ({ default: m.ApprovalsTab })));
const LazyAuditPackTab = lazy(() => import("./AuditPackTab").then((m) => ({ default: m.AuditPackTab })));
const LazyDataFoundationTab = lazy(() => import("./DataFoundationTab").then((m) => ({ default: m.DataFoundationTab })));
const LazyIncidentsTab = lazy(() => import("./IncidentsTab").then((m) => ({ default: m.IncidentsTab })));
const LazyInventoryTab = lazy(() => import("./InventoryTab").then((m) => ({ default: m.InventoryTab })));
const LazyPoliciesTab = lazy(() => import("./PoliciesTab").then((m) => ({ default: m.PoliciesTab })));
const LazyReviewsTab = lazy(() => import("./ReviewsTab").then((m) => ({ default: m.ReviewsTab })));

export const GOVERNANCE_TABS = [
  "overview",
  "policies",
  "approvals",
  "access",
  "data",
  "inventory",
  "reviews",
  "incidents",
  "activity",
  "evidence",
] as const;
export type GovernanceTab = (typeof GOVERNANCE_TABS)[number];

const isGovernanceTab = (v: unknown): v is GovernanceTab => GOVERNANCE_TABS.includes(v as GovernanceTab);

/**
 * Settings › Governança (docs/adr/doug-0136-guardrails-and-governance.md): one place for what agents may do here, the
 * workspace's kill switch and what the guardrails stopped. The settings page draws its title and lead; the ten tabs are
 * this section's own, opened on `?tab=` when a link names one. Inventário, Revisões and Incidentes are the AI
 * management system's, Auditoria its evidence pack (docs/adr/doug-0152-auditable-ai-governance.md, parts 2 and 3), and
 * Dados the Data Foundation (docs/adr/doug-0152-data-foundation.md). The server decides who reads and who changes each part
 * (`canEdit`, `canPause`, `canManageAgents`…): the tabs only follow what the overview says.
 */
export function GovernanceSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const search = useSearch({ strict: false }) as { tab?: unknown };
  const [tab, setTab] = useState<GovernanceTab>(isGovernanceTab(search.tab) ? search.tab : "overview");
  const overview = useGovernanceOverview(org.id);
  // The settings' search leads to a card of another tab while this one is open.
  const [wanted] = useOpenParam(SETTING_PARAM);
  useEffect(() => {
    if (wanted && isGovernanceTab(search.tab)) setTab(search.tab);
  }, [wanted, search.tab]);

  if (overview.isPending) return <LoadingList count={4} avatar={false} />;
  if (!overview.data) {
    return (
      <Card>
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      </Card>
    );
  }
  const data = overview.data;

  return (
    <div className="gov">
      <Tabs
        value={tab}
        onValueChange={setTab}
        label={t("settings.section.governance")}
        // The evidence for an audit only for who may export the audit (docs/adr/doug-0152-auditable-ai-governance.md).
        items={GOVERNANCE_TABS.filter((id) => id !== "evidence" || data.canViewAudit).map((id) => ({
          value: id,
          label: t(`governance.tabs.${id}`),
        }))}
      >
        <TabPanel value={tab}>
          {tab === "overview" ? (
            <OverviewTab overview={data} onTabChange={setTab} />
          ) : (
            <Suspense fallback={<LoadingList count={4} avatar={false} />}>
              {tab === "policies" && <LazyPoliciesTab overview={data} />}
              {tab === "approvals" && <LazyApprovalsTab overview={data} />}
              {tab === "access" && <LazyAccessAndLimitsTab overview={data} />}
              {tab === "data" && <LazyDataFoundationTab overview={data} />}
              {tab === "inventory" && <LazyInventoryTab />}
              {tab === "reviews" && <LazyReviewsTab />}
              {tab === "incidents" && <LazyIncidentsTab />}
              {tab === "activity" && (
                <div className="gov__activity">
                  {/* The full history for who reads it; anyone else keeps the guardrail events the overview carries. */}
                  {data.canViewAudit ? <LazyAuditSection /> : <RecentEvents events={data.recentEvents} />}
                </div>
              )}
              {tab === "evidence" && data.canViewAudit && <LazyAuditPackTab />}
            </Suspense>
          )}
        </TabPanel>
      </Tabs>
    </div>
  );
}
