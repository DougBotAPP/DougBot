import { useJevKey } from "@dougbot/client";
import { courtesyReminder, reminderDay } from "@dougbot/client/lib/jev-courtesy";
import { Button, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

const HIDDEN_KEY = "dougbot.jevCourtesy.hiddenOn";

function readHiddenOn(): string | null {
  try {
    if (localStorage.length === 0) return null;
    return localStorage.getItem(HIDDEN_KEY);
  } catch {
    return null;
  }
}

function writeHiddenOn(day: string): void {
  try {
    if (localStorage.length > 0 && localStorage.getItem(HIDDEN_KEY) === day) return;
    localStorage.setItem(HIDDEN_KEY, day);
  } catch {
    // Without storage it hides until the page loads again.
  }
}

/**
 * DougBot's courtesy week of Jev (docs/adr/doug-0105-jev-courtesy-relay.md): every day of the week, a line on top of
 * the work area for the server's owner (the only one `useJevKey` answers) with the days left and the way to connect
 * their own key, and once it ended with no key, that Jev is off. Hidden, it comes back the next day.
 */
export function JevCourtesyBanner() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const jev = useJevKey().data;
  const [hiddenOn, setHiddenOn] = useState<string | null>(null);
  const storedHiddenOn = useRef<string | null | undefined>(undefined);
  const reminder = courtesyReminder(jev);
  if (!reminder) return null;
  const today = reminderDay();
  if (hiddenOn === today) return null;
  if (storedHiddenOn.current === undefined) storedHiddenOn.current = readHiddenOn();
  if (storedHiddenOn.current === today) return null;
  const hide = () => {
    writeHiddenOn(today);
    storedHiddenOn.current = today;
    setHiddenOn(today);
  };
  const title =
    reminder.kind === "ended"
      ? t("jev.courtesy.banner.endedTitle")
      : reminder.lastDay
        ? t("jev.courtesy.banner.today")
        : t("jev.courtesy.banner.title", { count: reminder.days });
  return (
    <section className="outages" aria-label={t("jev.courtesy.banner.label")}>
      <div className="outage hold-banner" role="status">
        <Icon name="agent" size={20} className="outage__icon" />
        <span className="outage__text">
          <b>{title}</b>
          <span>{t(reminder.kind === "ended" ? "jev.courtesy.banner.endedSub" : "jev.courtesy.banner.sub")}</span>
        </span>
        <span className="outage__acts">
          <Button asChild size="sm" variant="primary">
            <Link to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: "usage" }} hash="jev">
              {t("jev.courtesy.banner.connect")}
            </Link>
          </Button>
        </span>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="close"
          className="outage__close"
          aria-label={t("jev.courtesy.banner.hide")}
          onClick={hide}
        />
      </div>
    </section>
  );
}
