import type { PortalBoardCard, PortalItem } from "@dougbot/client";
import { usePortalPlan } from "@dougbot/client";
import { portalLink, portalMonthName, portalPostedEntriesByMonth, portalWhen } from "@dougbot/client/lib/portal";
import { Chip, EmptyState, GroupHeading, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { resolvePortalLink, usePortalClientLinks } from "./portal-link";

/**
 * What was published on the portal or manually marked as delivered for a client, newest first under the month it went
 * out or was delivered. Titles are outside text, shown as plain words.
 */
export function PortalPosted({
  client,
  items,
  cards = [],
  onOpenCard,
  clientLinks,
}: {
  client: string;
  items: PortalItem[];
  cards?: PortalBoardCard[];
  onOpenCard?: (cardId: string) => void;
  clientLinks?: Record<string, string>;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const fallbackLinks = usePortalClientLinks();
  const links = clientLinks ?? fallbackLinks;
  const plan = usePortalPlan(org.id, client).data;
  // The Drive file of each post: the card tied to it (`item`) carries the files that went up.
  const fileOf = new Map(
    [...(plan?.lists.flatMap((list) => list.cards) ?? []), ...(plan?.unlisted ?? [])].flatMap((card) =>
      card.item && card.files[0] ? [[card.item, card.files[0].id] as const] : [],
    ),
  );
  if (items.length === 0 && cards.length === 0) {
    return <EmptyState size="page" icon="stageDone" title={t("portal.empty.posted")} />;
  }
  return (
    <div className="ac-groups portal-posted">
      {portalPostedEntriesByMonth(items, cards).map((group) => {
        const title = group.month ? portalMonthName(i18n.language, group.month) : t("portal.empty.noDate");
        return (
          <section key={group.month ?? "none"} aria-label={title}>
            <GroupHeading title={title} count={group.entries.length} />
            <ul className="list-card portal-posted__list">
              {group.entries.map((entry) => {
                if (entry.kind === "item") {
                  const { item } = entry;
                  const postUrl = portalLink(item.postUrl);
                  const post = postUrl ?? resolvePortalLink(item.link, { orgId: org.id, client: item.client, links });
                  const file = fileOf.get(item.id);
                  return (
                    <li key={entry.id} className="portal-posted__row">
                      <span className="portal-posted__text">
                        <span className="portal-posted__title">{item.title}</span>
                        <span className="portal-posted__meta">
                          <Chip>{t(`portal.types.${item.type}`)}</Chip>
                          {post && (
                            <a className="ac-link small" href={post} target="_blank" rel="noopener noreferrer">
                              {t(postUrl ? "portal.seePost" : "portal.openAtPortal")}
                              <Icon name="external" size={14} />
                            </a>
                          )}
                          {file && (
                            <Link
                              className="ac-link small"
                              to="/org/$orgId/drive"
                              params={{ orgId: org.id }}
                              search={{ artifact: file }}
                            >
                              {t("portal.seeDrive")}
                              <Icon name="drive" size={14} />
                            </Link>
                          )}
                        </span>
                      </span>
                      <time className="portal-posted__when tabular">
                        {portalWhen(i18n.language, entry.at) ?? t("portal.empty.noDate")}
                      </time>
                    </li>
                  );
                }
                const { card } = entry;
                const file = card.files[0]?.id;
                return (
                  <li key={entry.id} className="portal-posted__row">
                    <span className="portal-posted__text">
                      {onOpenCard ? (
                        <button
                          type="button"
                          className="portal-posted__title portal-posted__btn"
                          onClick={() => onOpenCard(card.id)}
                        >
                          {card.title}
                        </button>
                      ) : (
                        <span className="portal-posted__title">{card.title}</span>
                      )}
                      <span className="portal-posted__meta">
                        <Chip>{t(`portal.types.${card.type}`)}</Chip>
                        <Chip icon="check" tone="done">
                          {t("portal.manualStage.deliveredBadge")}
                        </Chip>
                        {card.approvalChannel && (
                          <Chip>
                            {t("portal.externalApproval.badge", {
                              channel: t(`portal.externalApproval.channels.${card.approvalChannel}`),
                            })}
                          </Chip>
                        )}
                        {file && (
                          <Link
                            className="ac-link small"
                            to="/org/$orgId/drive"
                            params={{ orgId: org.id }}
                            search={{ artifact: file }}
                          >
                            {t("portal.seeDrive")}
                            <Icon name="drive" size={14} />
                          </Link>
                        )}
                      </span>
                    </span>
                    <time className="portal-posted__when tabular">
                      {portalWhen(i18n.language, entry.at) ?? t("portal.empty.noDate")}
                    </time>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
