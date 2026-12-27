import { useMissionList } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { Button, PageHeader, SearchField, Toolbar } from "@dougbot/ui";
import { useDeferredValue, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFilterCopy } from "@/components/filters";
import { NewMissionDialog } from "@/components/missions/MissionDialogs";
import { MissionsTab } from "@/components/missions/MissionList";
import { useOrg } from "@/components/org-context";
import "./issues.css";

/**
 * Missions inside Tarefas (ADR doug-0018): a mission is a task an agent runs with a plan, so it lives with the tasks,
 * not under a list of conversations. Its own view of the board's page (`?view=missions`), with the way back to the
 * tasks before its title.
 */
export function MissionsView({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const copy = useFilterCopy();
  const [q, setQ] = useState("");
  const query = useDeferredValue(q.trim());
  const [creating, setCreating] = useState(false);
  const opens = can(org, "post") && can(org, "assign_work");
  // With none yet, the empty state holds the button (the same two lists it reads, unfiltered).
  const open = useMissionList(org.id, { status: "open" });
  const closed = useMissionList(org.id, { status: "closed" });
  const none = open.data?.missions.length === 0 && closed.data?.missions.length === 0;
  return (
    <div className="page issues">
      <div className="issues__main">
        <PageHeader
          className="issues-head"
          lead={
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="chevronLeft"
              aria-label={t("issues.missions.back")}
              title={t("issues.missions.back")}
              onClick={onBack}
            />
          }
          title={t("missions.title")}
          meta={t("missions.subtitle")}
          actions={
            opens &&
            !none && (
              <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
                {t("missions.new.open")}
              </Button>
            )
          }
        />
        <Toolbar
          search={
            <SearchField
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onClear={() => setQ("")}
              clearLabel={copy.clearSearch}
              placeholder={t("missions.search")}
              aria-label={t("missions.search")}
            />
          }
        />
        <MissionsTab filters={{ q: query }} onNew={() => setCreating(true)} onClear={() => setQ("")} />
        <NewMissionDialog open={creating} onOpenChange={setCreating} />
      </div>
    </div>
  );
}

export { MissionsLine } from "./MissionsLine";
