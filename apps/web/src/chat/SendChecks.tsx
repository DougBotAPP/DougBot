import { useLinkCheck, usePromiseCheck } from "@dougbot/client";
import { linkNotice } from "@dougbot/client/lib/link-check";
import { promiseConflict, promisePhrase, rewritePromise } from "@dougbot/client/lib/promise-check";
import { Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import "./send-checks.css";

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
  const notice = linkNotice(t, links);
  if (!promise.verdict && !notice) return null;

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
              {promiseConflict(t, i18n.language, conflict)}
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
      {notice && (
        <section className="send-check ac-iconline" aria-label={t("promiseCheck.links.region")} aria-live="polite">
          <Icon name={notice.issue ? "alert" : notice.open ? "check" : "link"} size={16} />
          <span className="ac-actline send-check__line">
            <span className="send-check__words">{notice.words}</span>
            {notice.action && (
              <span className="ac-acts send-check__acts">
                <button
                  type="button"
                  className="ac-link send-check__offer"
                  title={t("promiseCheck.links.testHint")}
                  onClick={links.checkAll}
                >
                  {notice.action}
                </button>
              </span>
            )}
          </span>
        </section>
      )}
    </div>
  );
}
