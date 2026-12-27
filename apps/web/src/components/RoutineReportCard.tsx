import { type Routine, useRoutineById } from "@dougbot/client";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import {
  ROUTINE_REPORT_SECTIONS,
  type RoutineMetric,
  type RoutineReportParts,
  routineReportLayout,
} from "@dougbot/client/lib/routines";
import { Button, Chip, Icon, type IconName } from "@dougbot/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { DetailsLink } from "@/components/details-link";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { formatDateTime } from "@/lib/intl";
import { useRoutineControls, useWhen } from "@/pages/routines-helpers";
import { RoutineReport } from "./ChatNotices";
import "./routine-report-card.css";

/** Each list's mark: what it checked, what is missing, what comes next. */
const SECTION_MARK: Record<(typeof ROUTINE_REPORT_SECTIONS)[number], IconName> = {
  checked: "check",
  missing: "clock",
  next: "arrowRight",
};

/**
 * A routine's report as a card (`meta.routineReport`): what it is about and why it came (who set it up, when it runs),
 * its numbers first as tiles when it has any, then what it checked, what is missing and what comes next, what is out of its reach, and the full text on demand.
 * Nothing new since the last report: one line. The routine's own page opens in place.
 */
export function RoutineReportCard({
  routineId,
  name,
  parts,
  text,
  spoken = false,
}: {
  routineId: string;
  /** The name the message carries, when the routine itself isn't in the viewer's list. */
  name: string;
  parts: RoutineReportParts;
  /** The report's words the card opens on demand: all of them, or what comes after the ones said above it. */
  text: string;
  /** Its opening words stand above the card, as its agent's message: with nothing new they are the one line. */
  spoken?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const routine = useRoutineById(org.id, routineId).data ?? null;
  const [open, setOpen] = useState(false);
  const reportId = useId();
  const title = routine?.name.trim() || name;
  const details = routine && (
    <DetailsLink item={{ kind: "routine", id: routineId }} className="rrc__link">
      {t("channel.routineCard.open")}
      <Icon name="chevronRight" size={14} />
    </DetailsLink>
  );
  const simple = simpleModeOf(org.chatPrefs) && !parts.nothingNew;
  const { visible, details: extra } = routineReportLayout(parts, simple);
  const creator = simple && routine?.createdByUserId ? <Why routine={routine} /> : null;
  const full =
    text.trim() || extra || creator ? (
      <button
        type="button"
        className="rrc__toggle"
        aria-controls={open ? reportId : undefined}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open
          ? t(simple ? "channel.routineCard.hideDetails" : "channel.routineCard.hideFull")
          : simple || parts.nothingNew
            ? t("channel.routineCard.details")
            : t("channel.routineCard.full")}
        <Icon name={open ? "chevronUp" : "chevronDown"} size={14} />
      </button>
    ) : null;
  const report = open && (
    <div id={reportId} className="rrc__report">
      {creator}
      {extra && <ReportBody parts={extra} />}
      {text.trim() && <RoutineReport text={text} />}
    </div>
  );

  if (parts.nothingNew)
    return (
      <div className="rrc rrc--quiet">
        <Head title={title} routine={routine} />
        {!spoken && <p className="rrc__headline">{parts.headline}</p>}
        {(full || details) && (
          <div className="rrc__acts">
            {full}
            {details}
          </div>
        )}
        {report}
      </div>
    );

  return (
    <div className={simple ? "rrc rrc--simple" : "rrc"}>
      <Head title={title} routine={routine} showCreator={!simple} />
      <ReportBody parts={visible} simple={simple} />
      {(full || details) && (
        <div className="rrc__acts">
          {full}
          {routine?.canManage && routine.active && (!simple || !full || open) ? (
            <div className="rrc__manage ac-tailrow">
              {details}
              <PauseButton routine={routine} />
            </div>
          ) : (
            details
          )}
        </div>
      )}
      {report}
    </div>
  );
}

function ReportBody({ parts, simple = false }: { parts: RoutineReportParts; simple?: boolean }) {
  const { t } = useTranslation();
  const sections = ROUTINE_REPORT_SECTIONS.filter((key) => parts[key].length > 0);
  return (
    <>
      {parts.metrics.length > 0 && <Metrics metrics={parts.metrics} />}
      {parts.headline && <p className="rrc__headline">{parts.headline}</p>}
      {sections.length > 0 && (
        <dl className="rrc__parts">
          {sections.map((key) => (
            <div key={key} className="rrc__part" data-part={key}>
              <dt className={simple && key === "next" ? "ac-visually-hidden" : undefined}>
                <Icon name={SECTION_MARK[key]} size={14} />
                {t(`channel.routineCard.${key}`)}
              </dt>
              <dd>
                <ul>
                  {parts[key].map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {parts.blocked && (
        <div className="rrc__blocked ac-iconline" role="note">
          <Icon name="alert" size={16} />
          <span>{parts.blocked}</span>
        </div>
      )}
    </>
  );
}

/** The report's scoreboard: each number on a tile, what it counts over it and its note under it. */
function Metrics({ metrics }: { metrics: RoutineMetric[] }) {
  return (
    <div className="rrc__board">
      <dl className="rrc__metrics" data-count={metrics.length}>
        {metrics.map((m) => (
          <div key={m.label} className="rrc__metric" data-tone={m.tone ?? undefined}>
            <dt>{m.label}</dt>
            <dd className="rrc__value">{m.value}</dd>
            {m.note && <dd className="rrc__note">{m.note}</dd>}
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The routine's mark, what it is about and when it runs. */
function Head({
  title,
  routine,
  showCreator = true,
}: {
  title: string;
  routine: Routine | null;
  showCreator?: boolean;
}) {
  const { t } = useTranslation();
  const when = useWhen(routine?.trigger.type === "email");
  return (
    <div className="rrc__head">
      <div className="rrc__title">
        <Icon className="rrc__mark" name="routines" size={18} inline />
        <b>{title}</b>
      </div>
      {routine?.state === "paused" && <Chip icon="pause">{t("routines.paused")}</Chip>}
      {routine && <span className="rrc__when">{when(routine)}</span>}
      {showCreator && routine?.createdByUserId && <Why routine={routine} />}
    </div>
  );
}

/** Why it came: who set it up, and when. */
function Why({ routine }: { routine: Routine }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const date = formatDateTime(i18n.language, routine.createdAt, { day: "numeric", month: "short" });
  const by = routine.createdByUserId;
  if (!by) return null;
  const line =
    by === me.user.id
      ? t("channel.routineCard.whyYou", { date })
      : t("channel.routineCard.whyOther", { date, name: dir.memberById.get(by)?.name ?? t("channel.unknownPerson") });
  return <p className="rrc__why">{line}</p>;
}

function PauseButton({ routine }: { routine: Routine }) {
  const { t } = useTranslation();
  const controls = useRoutineControls(routine);
  return (
    <Button
      className="ac-tail"
      size="sm"
      variant="ghost"
      icon="pause"
      loading={controls.action.isPending}
      onClick={() => controls.setActive(false)}
    >
      {t("channel.routineCard.pause")}
    </Button>
  );
}
