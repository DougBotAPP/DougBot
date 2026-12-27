import { MISSIONS_WAITING_COUNT, useMissionList } from "@dougbot/client";
import { Button, Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import "./issues.css";

/**
 * On the tasks' page, while missions run: "2 missões em andamento · 1 esperando você" and the way to them. Nothing
 * when none runs, so a workspace that never used one never sees the word.
 */
export function MissionsLine({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const counts = useMissionList(org.id, { status: "open", limit: 1 }).data?.counts;
  const waiting = useMissionList(org.id, MISSIONS_WAITING_COUNT).data?.counts.waitingYou ?? 0;
  const active = counts?.active ?? 0;
  if (active === 0) return null;
  return (
    <section className="issues-now" aria-label={t("missions.title")}>
      <div className="issues-stalled issues-missions">
        <Icon name="flag" size={16} className="issues-stalled__icon" />
        <span className="issues-stalled__text">
          <b>{t("issues.missions.running", { count: active })}</b>
          {waiting > 0 && <span> · {t("issues.missions.waiting", { count: waiting })}</span>}
        </span>
        <span className="issues-stalled__acts">
          <Button size="sm" variant="ghost" onClick={onOpen}>
            {t("issues.missions.see")}
          </Button>
        </span>
      </div>
    </section>
  );
}
