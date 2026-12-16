import { type Routine, useRoutineById } from "@dougbot/client";
import { routineDelivery, routineStamp } from "@dougbot/client/lib/routine-delivery";
import type { ROUTINE_REPORT_SECTIONS, RoutineMetric, RoutineReportParts } from "@dougbot/client/lib/routines";
import { Button, Chip, Icon, type IconName } from "@dougbot/ui";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { DetailsLink } from "@/components/details-link";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useRoutineControls, useWhen } from "@/pages/routines-helpers";
import { RoutineReport } from "./ChatNotices";
import "./routine-report-card.css";

/** Each list's mark: what it checked, what is missing, what comes next. */
const SECTION_MARK: Record<(typeof ROUTINE_REPORT_SECTIONS)[number], IconName> = {
  checked: "check",
  missing: "clock",
  next: "arrowRight",
};

export function RoutineReportCard({
  routineId,
  name,
  parts,
  text,
  opening = "",
  files,
}: {
  routineId: string;
  /** The name the message carries, when the routine itself isn't in the viewer's list. */
  name: string;
  parts: RoutineReportParts;
  /** The report's words the card opens on demand: all of them, or what comes after the ones said above it. */
  text: string;
  /** Its opening words stand above the card, as its agent's message: with nothing new they are the one line. */
  opening?: string;
  files?: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const routine = useRoutineById(org.id, routineId).data ?? null;
  const [open, setOpen] = useState(false);
  const reportId = useId();
  const { kind, sections, timeline, headline, blocked } = routineDelivery(parts, opening, Boolean(files));
  const [expanded, setExpanded] = useState<Partial<Record<(typeof ROUTINE_REPORT_SECTIONS)[number], boolean>>>({});
  const title = routine?.name.trim() || name;
  const details = routine && (
    <DetailsLink item={{ kind: "routine", id: routineId }} className="rrc__link">
      {t("channel.routineCard.open")}
      <Icon name="chevronRight" size={14} />
    </DetailsLink>
  );
  const full =
    text.trim() && text.trim() !== headline ? (
      <button
        type="button"
        className="rrc__toggle"
        aria-controls={open ? reportId : undefined}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open
          ? t("channel.routineCard.hideFull")
          : kind === "quiet"
            ? t("channel.routineCard.details")
            : t("channel.routineCard.full")}
        <Icon name={open ? "chevronUp" : "chevronDown"} size={14} />
      </button>
    ) : null;
  const report = open && (
    <div id={reportId} className="rrc__report">
      <RoutineReport text={text} />
    </div>
  );

  const quiet = kind === "quiet";
  return (
    <div className={quiet ? "rrc rrc--quiet" : "rrc"} data-delivery={kind}>
      <Head title={title} routine={routine} routineId={routineId} quiet={quiet} />
      {blocked && (
        <div className="rrc__blocked ac-iconline" role="note">
          <Icon name="alert" size={20} />
          <span>{blocked}</span>
        </div>
      )}
      {files}
      {!quiet && parts.metrics.length > 0 && <Metrics metrics={parts.metrics} />}
      {headline && <p className="rrc__headline">{headline}</p>}
      {timeline && (
        <ol className="rrc__agenda">
          {timeline.events.map(({ time, title }) => (
            <li key={time + title}>
              <b>{time}</b>
              <span>{title}</span>
            </li>
          ))}
        </ol>
      )}
      {!quiet && sections.length > 0 && (
        <dl className="rrc__parts">
          {sections.map(({ key, items, hidden }) => (
            <div className="rrc__part" key={key} data-part={key}>
              <dt>
                {kind === "followUp" && key !== "next" ? (
                  <b>{items.length}</b>
                ) : (
                  <Icon name={SECTION_MARK[key]} size={16} />
                )}
                {t(`channel.routineCard.${key}`)}
              </dt>
              <dd>
                <ul>
                  {items.slice(0, expanded[key] ? undefined : items.length - hidden).map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>{" "}
                {hidden > 0 && (
                  <button
                    className="rrc__toggle"
                    type="button"
                    aria-expanded={Boolean(expanded[key])}
                    onClick={() => setExpanded((old) => ({ ...old, [key]: !old[key] }))}
                  >
                    {expanded[key] ? t("folded.less") : `${t("channel.long.more")} (${hidden})`}
                    <Icon name={expanded[key] ? "chevronUp" : "chevronDown"} size={14} />
                  </button>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {!quiet && routine?.createdByUserId && <Why routine={routine} />}
      {(full || details) && (
        <div className="rrc__acts">
          {full}
          {details}
          {!quiet && routine?.canManage && routine.active && <PauseButton routine={routine} />}
        </div>
      )}
      {report}
    </div>
  );
}

/** The leading figure gets its own line. */
function Metrics({ metrics }: { metrics: RoutineMetric[] }) {
  return (
    <div className="rrc__board">
      <dl className="rrc__metrics" data-count={metrics.length}>
        {metrics.map((m) => (
          <div key={m.label + m.value} className="rrc__metric" data-tone={m.tone ?? undefined}>
            <dt>{m.label}</dt>
            <dd className="rrc__value" data-long={m.value.length > 13 || undefined}>
              {m.value}
            </dd>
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
  routineId,
  quiet,
}: {
  routineId: string;
  quiet: boolean;
  title: string;
  routine: Routine | null;
}) {
  const { t } = useTranslation();
  const when = useWhen(routine?.trigger.type === "email");
  return (
    <div className="rrc__head">
      <div className="rrc__title">
        <svg className="rrc__mark" width="18" height="18" viewBox="0 0 19 19" aria-hidden="true">
          <path d={routineStamp(routineId)} fill="currentColor" />
        </svg>
        <b>{title}</b>
      </div>
      {routine?.state === "paused" && <Chip icon="pause">{t("routines.paused")}</Chip>}
      {routine && !quiet && <span className="rrc__when">{when(routine)}</span>}
    </div>
  );
}

/** Why it came: who set it up, and when. */
function Why({ routine }: { routine: Routine }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const date = new Date(routine.createdAt).toLocaleDateString(i18n.language, { day: "numeric", month: "short" });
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
