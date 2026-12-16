import { type Routine, useRoutineById } from "@dougbot/client";
import { metricTexture, reportSubject, routineDelivery, routineStamp } from "@dougbot/client/lib/routine-delivery";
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
  const [allEvents, setAllEvents] = useState(false);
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
        <div className="rrc__blocked" role="note">
          <Icon name="alert" size={20} />
          <span>{blocked}</span>
        </div>
      )}
      {files}
      {!quiet && kind !== "alert" && parts.metrics.length > 0 && (
        <Metrics metrics={parts.metrics} lead={kind === "numbers"} />
      )}
      {headline && <p className="rrc__headline">{headline}</p>}
      {timeline && (
        <div>
          <ol className="rrc__agenda">
            {timeline.events.slice(0, allEvents ? undefined : 3).map(({ time, title }) => (
              <li key={time + title}>
                <b>{time}</b>
                <span>
                  <Observation line={title} />
                </span>
              </li>
            ))}
          </ol>
          {timeline.events.length > 3 && (
            <More open={allEvents} hidden={timeline.events.length - 3} toggle={() => setAllEvents(!allEvents)} />
          )}
        </div>
      )}
      {sections.length > 0 && (
        <dl className="rrc__parts">
          {sections.map(({ key, items, hidden }) => {
            const focus = kind === "followUp" && key === "missing";
            const folded = hidden === items.length;
            const toggle = () => setExpanded((old) => ({ ...old, [key]: !old[key] }));
            const label = (
              <>
                <Icon name={SECTION_MARK[key]} size={16} />
                {t(`channel.routineCard.${key}`)}
              </>
            );
            return (
              <div className="rrc__part" key={key} data-part={key}>
                <dt>
                  {focus ? (
                    <>
                      <b>{items.length}</b>
                      {t(items.length === 1 ? "channel.routineCard.onePending" : "channel.routineCard.pending")}
                    </>
                  ) : folded ? (
                    <button
                      className="rrc__toggle"
                      type="button"
                      aria-expanded={Boolean(expanded[key])}
                      onClick={toggle}
                    >
                      {label} ({items.length}) <Icon name={expanded[key] ? "chevronUp" : "chevronDown"} size={16} />
                    </button>
                  ) : (
                    label
                  )}
                </dt>
                <dd>
                  {(!folded || expanded[key]) && (
                    <ul>
                      {items.slice(0, expanded[key] ? undefined : items.length - hidden).map((item) => (
                        <li key={item}>
                          <Observation line={item} />
                        </li>
                      ))}
                    </ul>
                  )}
                  {hidden > 0 && !folded && <More open={Boolean(expanded[key])} hidden={hidden} toggle={toggle} />}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      {kind === "alert" && parts.metrics.length > 0 ? <Metrics metrics={parts.metrics} lead={false} /> : null}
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

function Observation({ line }: { line: string }) {
  const subject = reportSubject(line);
  return subject ? (
    <>
      <strong>{subject}</strong>
      {line.slice(subject.length)}
    </>
  ) : (
    line
  );
}

function More({ open, hidden, toggle }: { open: boolean; hidden: number; toggle: () => void }) {
  const { t } = useTranslation();
  return (
    <button className="rrc__toggle" type="button" aria-expanded={open} onClick={toggle}>
      {open ? t("folded.less") : `${t("channel.long.more")} (${hidden})`}
      <Icon name={open ? "chevronUp" : "chevronDown"} size={14} />
    </button>
  );
}

function Metrics({ metrics, lead }: { metrics: RoutineMetric[]; lead: boolean }) {
  return (
    <div className="rrc__board">
      <dl className="rrc__metrics" data-count={metrics.length}>
        {metrics.map((m, i) => (
          <div key={m.label + m.value} className="rrc__metric" data-tone={m.tone ?? undefined}>
            {lead && i === 0 && m.value.length < 12 && (
              <svg aria-hidden="true" className="rrc__texture" viewBox="0 0 144 80">
                <path d={metricTexture} fill="currentColor" />
              </svg>
            )}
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
  const stamp = routineStamp(routineId);
  const when = useWhen(routine?.trigger.type === "email");
  return (
    <div className="rrc__head">
      <div className="rrc__title" data-long={title.length > 32 || undefined}>
        <svg
          className="rrc__mark"
          data-lime={stamp.lime || undefined}
          width="40"
          height="40"
          viewBox="0 0 40 40"
          aria-hidden="true"
        >
          <path d={stamp.path} fill="currentColor" />
        </svg>
        <div>
          <b>{title}</b>
          {routine && !quiet && <div className="rrc__when">{when(routine)}</div>}
        </div>
      </div>
      {routine?.state === "paused" && <Chip icon="pause">{t("routines.paused")}</Chip>}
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
