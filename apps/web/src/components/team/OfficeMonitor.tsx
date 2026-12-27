import { asksPicture, desktopStatusState, useDesktopPicture, useDesktopStatus } from "@dougbot/client";
import { pictureWhen } from "@dougbot/client/lib/agent-computer";
import { activityLine } from "@dougbot/client/lib/task-manager";
import { Button, Icon, onScreenNow } from "@dougbot/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenComputer, useOpenedComputer } from "@/components/computer/open";
import { useOrg } from "@/components/org-context";
import { useWindowActive } from "@/hooks/useWindowActive";

/** Only visible desks take pictures. A live connection belongs to the computer dialog alone. */
export function OfficeMonitor({
  agentId,
  activity,
  now,
  working,
  paused = false,
}: {
  agentId: string;
  activity: Record<string, number[]>;
  now: number;
  working: boolean;
  paused?: boolean;
}) {
  const { org, me } = useOrg();
  const { t, i18n } = useTranslation();
  const target = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const active = useWindowActive();
  const opened = useOpenedComputer();
  const open = useOpenComputer();
  useEffect(() => {
    const node = target.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setVisible(onScreenNow(entries) === true));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const shown = visible && active && !opened && !paused;
  const status = useDesktopStatus(org.id, agentId, { enabled: shown, wake: false, poll: shown ? 15_000 : false });
  const screen = status.isSuccess && desktopStatusState(status.data, me.user.id) === null ? status.data : null;
  const enabled = asksPicture(shown, screen);
  const shot = useDesktopPicture(org.id, agentId, { enabled, working });
  const picture = enabled && shot.isSuccess && !shot.data.reason ? shot.data.picture : null;
  return (
    <div ref={target} className="office-monitor">
      {picture ? (
        <button
          className="office-monitor__picture"
          type="button"
          onClick={() => open(agentId)}
          aria-label={t("teamOffice.screen")}
        >
          <img src={`data:image/jpeg;base64,${picture.data}`} alt="" />
          <span>{pictureWhen(t, i18n.language, picture.capturedAt, new Date(now))}</span>
          <Icon name="expand" size={16} />
        </button>
      ) : (
        <ActivityChart agentId={agentId} activity={activity} />
      )}
    </div>
  );
}

export function ScreenButton({ agentId, runningOnly }: { agentId: string; runningOnly: boolean }) {
  const { org, me } = useOrg();
  const { t } = useTranslation();
  const active = useWindowActive();
  const opened = useOpenedComputer();
  const open = useOpenComputer();
  const poll = active && !opened ? 15_000 : false;
  const status = useDesktopStatus(org.id, agentId, { wake: false, poll });
  if (
    !status.isSuccess ||
    (runningOnly && !status.data.running) ||
    desktopStatusState(status.data, me.user.id) !== null
  )
    return null;
  return (
    <Button size="sm" icon="computer" onClick={() => open(agentId)}>
      {t("teamOffice.screen")}
    </Button>
  );
}

/** Counts from the last 30 one-minute buckets. Keep gaps empty even while the model is working. */
export function ActivityChart({ activity, agentId }: { activity: Record<string, number[]>; agentId: string }) {
  const { t } = useTranslation();
  const counts = activityLine(activity, agentId);
  const peak = Math.max(1, ...counts);
  const total = counts.reduce((sum, n) => sum + n, 0);
  return (
    <div className="office-activity">
      <div>
        <span>{t("teamOffice.activity")}</span>
        <b>{t("teamOffice.calls", { count: total })}</b>
      </div>
      <svg viewBox="0 0 300 48" preserveAspectRatio="none" aria-hidden="true">
        {[8, 26, 44].map((y) => (
          <path key={y} d={`M0 ${y}H300`} stroke="var(--line2)" strokeDasharray="2 4" />
        ))}
        {counts.map((n, i) => {
          const h = n ? Math.max(4, (n * 42) / peak) : 2;
          const x = 2 + i * 10;
          return (
            <rect
              key={x}
              x={x}
              y={46 - h}
              width={6}
              height={h}
              rx={2}
              fill={n ? (i === counts.length - 1 ? "var(--office-now)" : "currentColor") : "var(--line-strong)"}
            />
          );
        })}
      </svg>
    </div>
  );
}
