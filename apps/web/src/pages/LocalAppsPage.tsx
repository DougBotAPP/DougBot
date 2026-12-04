import { PageHeader } from "@dougbot/ui";
import { LocalAppsSection } from "@/components/local-apps/LocalAppsSection";
import { useLocalAppsWords } from "@/components/local-apps/words";
import { useOrg } from "@/components/org-context";

/**
 * Workspace Mini-Apps catalog page (`/org/$orgId/apps`).
 * Adapted from OpenMausBot (`src/components/published-apps/PublishedAppsPage.tsx`, Apache-2.0).
 */
export function LocalAppsPage() {
  const { org } = useOrg();
  const w = useLocalAppsWords();
  return (
    <div className="page page--list">
      <PageHeader title={w.title} meta={w.subtitle} />
      <LocalAppsSection orgId={org.id} />
    </div>
  );
}
