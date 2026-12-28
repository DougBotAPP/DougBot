import { useLinkCheck, usePromiseCheck } from "@dougbot/client";
import { capitalize } from "@dougbot/client/lib/format";
import { type LinkCheck, linkLabel, linkTrouble } from "@dougbot/client/lib/link-check";
import { promisePhrase, rewritePromise } from "@dougbot/client/lib/promise-check";
import { Icon } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import "./send-checks.css";

const relativeDayFormatters = new Map<string, Intl.RelativeTimeFormat>();
const weekdayFormatters = new Map<string, Intl.DateTimeFormat>();
const weekdayDayFormatters = new Map<string, Intl.DateTimeFormat>();

function relativeDayFormatter(locale: string): Intl.RelativeTimeFormat {
  let fmt = relativeDayFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeDayFormatters.set(locale, fmt);
  }
  return fmt;
}

function dateFormatter(locale: string, withDay: boolean): Intl.DateTimeFormat {
  const cache = withDay ? weekdayDayFormatters : weekdayFormatters;
  let fmt = cache.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, withDay ? { weekday: "long", day: "numeric" } : { weekday: "long" });
    cache.set(locale, fmt);
  }
  return fmt;
}

/** "Sexta-feira", "Amanhã", "Hoje": the promised day as the line names it. */
export function dayName(day: string, locale: string) {
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const d = new Date(`${day}T12:00:00`);
  const diff = Math.round((d.getTime() - start.getTime()) / 86_400_000);
  const said =
    diff >= 0 && diff <= 1
      ? relativeDayFormatter(locale).format(diff, "day")
      : dateFormatter(locale, diff >= 7).format(d);
  return capitalize(said, locale);
}

function linkLine(t: TFunction, c: LinkCheck) {
  const site = linkLabel(c.url);
  if (c.verdict === "asks_access" && c.blocked) return t("promiseCheck.links.blocked", { count: c.blocked });
  if (c.verdict === "asks_access") return t("promiseCheck.links.asksAccess", { site });
  if (c.verdict === "broken") return t("promiseCheck.links.broken", { site });
  return t("promiseCheck.links.unchecked", { site });
}

/**
 * The checks a draft gets before it leaves, one quiet line each above the field: a deadline that lands on an already
 * full moment of the writer's own day, with a quieter one a tap away ("Antes de você prometer"), and the draft's links
 * as the people here would open them ("Na pele do cliente"). Nothing is sent or stored; dismissing keeps it quiet.
 * A hook, so the composer gets null (and draws no empty header) when there is nothing to say.
 */
export function useSendChecks({
  orgId,
  channelId,
  draft,
  onDraft,
  links: linksOn,
}: {
  orgId: string;
  channelId: string;
  draft: string;
  onDraft: (next: string) => void;
  /** Links are checked where someone else reads the message (not a DM with an agent). */
  links: boolean;
}) {
  const { t, i18n } = useTranslation();
  const promise = usePromiseCheck(orgId, draft);
  const origin = typeof window === "undefined" ? null : window.location.origin;
  const links = useLinkCheck(orgId, channelId, draft, origin, linksOn);
  const trouble = linkTrouble(links.results);
  const asked = links.results.length > 0 && links.pending.length === 0;
  const showLinks = linksOn && links.links.length > 0 && (trouble.length > 0 || links.pending.length > 0 || asked);
  if (!promise.verdict && !showLinks) return null;

  const { found, verdict } = promise;
  const conflict = verdict?.conflict;
  const alt = verdict?.alternative;
  const altPhrase = found && alt ? promisePhrase(found, alt) : null;

  return (
    <div className="send-checks">
      {found && conflict && (
        <section className="send-check ac-iconline" aria-label={t("promiseCheck.region")} aria-live="polite">
          <Icon name="calendar" size={16} />
          <span className="ac-actline send-check__line">
            <span className="send-check__words">
              {conflict.kind === "busy_day"
                ? t("promiseCheck.busy", {
                    day: dayName(conflict.day, i18n.language),
                    count: conflict.tasks + conflict.cards + conflict.meetings,
                  })
                : conflict.title
                  ? t("promiseCheck.meeting", { title: conflict.title, until: conflict.until })
                  : t("promiseCheck.meetingPrivate", { until: conflict.until })}
              {!alt && <span className="send-check__quiet"> {t("promiseCheck.noOffer")}</span>}
            </span>
            <span className="ac-acts send-check__acts">
              {alt && altPhrase && (
                <button
                  type="button"
                  className="ac-link send-check__offer"
                  title={t("promiseCheck.offerHint")}
                  onClick={() => onDraft(rewritePromise(draft, found, alt))}
                >
                  {t("promiseCheck.offer", { when: altPhrase })}
                </button>
              )}
              <button type="button" className="ac-link send-check__quiet-btn" onClick={promise.dismiss}>
                {t("promiseCheck.dismiss")}
              </button>
            </span>
          </span>
        </section>
      )}
      {showLinks && (
        <section className="send-check ac-iconline" aria-label={t("promiseCheck.links.region")} aria-live="polite">
          <Icon name={trouble.length > 0 ? "alert" : asked ? "check" : "link"} size={16} />
          <span className="ac-actline send-check__line">
            <span className="send-check__words">
              {trouble.length > 0
                ? linkLine(t, trouble[0] as LinkCheck)
                : links.checking
                  ? t("promiseCheck.links.checking")
                  : links.failed
                    ? t("promiseCheck.links.failed")
                    : asked
                      ? t("promiseCheck.links.allOpen", { count: links.results.length })
                      : null}
            </span>
            {links.pending.length > 0 && !links.checking && (
              <span className="ac-acts send-check__acts">
                <button
                  type="button"
                  className="ac-link send-check__offer"
                  title={t("promiseCheck.links.testHint")}
                  onClick={links.checkAll}
                >
                  {links.failed
                    ? t("promiseCheck.links.retry")
                    : t("promiseCheck.links.test", { count: links.pending.length })}
                </button>
              </span>
            )}
          </span>
        </section>
      )}
    </div>
  );
}
