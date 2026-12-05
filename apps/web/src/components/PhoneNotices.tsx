import { useNotificationCount, usePortalToSchedule } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { Icon } from "@dougbot/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useOrg } from "./org-context";
import { countToSchedule, phoneNotices } from "./phone-places";
import { usePortalOn } from "./SidebarSetup";

/**
 * The bell in the phone browser's top bar (`ShellBar`), before the person's face: a round button that opens what waits
 * on them, its count on its corner in the tab bar's red.
 */
export function PhoneNotices() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const portalOn = usePortalOn();
  const waiting = useNotificationCount(org.id).data?.waiting ?? 0;
  const toSchedule = usePortalToSchedule(org.id, portalOn && can(org, "assign_work"));
  const count = waiting + (portalOn ? countToSchedule(toSchedule.data?.items ?? []) : 0);
  const bell = phoneNotices(t, org.id, pathname, count, labShape(org));
  return (
    <Link
      to={bell.href as never}
      className="shell__bar-round shell__bar-bell"
      aria-label={bell.label}
      aria-current={bell.active ? "page" : undefined}
    >
      <Icon name={bell.icon} size={18} />
      {bell.badge ? (
        <span className="shell__bar-count" aria-hidden="true">
          {bell.badge}
        </span>
      ) : null}
    </Link>
  );
}
