/*
 * The lab's Home, "Esperando por você" (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): what needs the
 * person's answer, what they haven't read, what is in review, the agents at work and today's routines, as plain lists.
 * Each row opens the conversation where it lives: an approval is decided on its card there, never on a page of its
 * own. Read from what the app already loads (what waits on me, the DMs and channels, the agents' work, reviews,
 * routines).
 */
import type { WaitingItem } from "@dougbot/client";
import { useAgentStatuses, useChannels, useDms, useRoutines, useVideoReviews, useWaitingOnMe } from "@dougbot/client";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { formatTime } from "@dougbot/client/lib/format";
import { previewBody } from "@dougbot/client/lib/message-body";
import { looksUnread } from "@dougbot/client/lib/unread";
import { Avatar, cx, Skeleton, SkeletonGroup, useAfterSkeleton } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import "./lab-home.css";

/** The loading card's rows, each its own width so they don't look stamped. */
const GHOST_ROWS = ["62%", "48%", "70%"];

type Go = { to: string; params?: Record<string, string>; search?: Record<string, string> };

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="lab-home__section">
      <h2 className="lab-home__section-title">
        {title}
        {count ? <span className="lab-home__count">{count}</span> : null}
      </h2>
      <ul className="lab-home__list">{children}</ul>
    </section>
  );
}

function Row({
  lead,
  title,
  detail,
  badge,
  onOpen,
}: {
  lead?: ReactNode;
  title: string;
  detail: string;
  badge?: string;
  onOpen: () => void;
}) {
  return (
    <li>
      <button type="button" className="lab-home__row" onClick={onOpen}>
        {lead && <span className="lab-home__lead">{lead}</span>}
        <span className="lab-home__text">
          <span className="lab-home__row-title">{title}</span>
          <span className="lab-home__row-detail">{detail}</span>
        </span>
        {badge && <span className="lab-home__badge">{badge}</span>}
      </button>
    </li>
  );
}

/** Where an item that waits on me is answered: its thread, the agent's DM, or its channel. */
function placeOf(item: WaitingItem): Go | null {
  const s = item.source;
  const agent = item.asker?.type === "agent" ? item.asker.id : null;
  if (s.threadId) return { to: "/org/$orgId/threads/$threadId", params: { threadId: s.threadId } };
  if (s.dmId && agent)
    return {
      to: "/org/$orgId/dm/agent/$agentId",
      params: { agentId: agent },
      ...(s.messageId ? { search: { m: s.messageId } } : {}),
    };
  if (s.channelId)
    return {
      to: "/org/$orgId/c/$channelId",
      params: { channelId: s.channelId },
      ...(s.messageId ? { search: { m: s.messageId } } : {}),
    };
  if (agent) return { to: "/org/$orgId/dm/agent/$agentId", params: { agentId: agent } };
  return null;
}

export function LabHome() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const dir = useDirectory(orgId);
  const waiting = useWaitingOnMe(orgId);
  const dmsQuery = useDms(orgId);
  const channelsQuery = useChannels(orgId);
  const dms = dmsQuery.data ?? [];
  const channels = channelsQuery.data ?? [];
  const channelById = new Map(channels.map((c) => [c.id, c]));
  const statuses = useAgentStatuses(orgId).data ?? [];
  const reviews = useVideoReviews(orgId).data ?? [];
  const routines = useRoutines(orgId).data ?? [];
  const go = (g: Go) => void navigate({ to: g.to, params: { orgId, ...g.params }, search: g.search ?? {} } as never);
  const agentName = (id: string) => dir.agentById.get(id)?.name ?? "";

  // What needs my answer, one row per place it waits (an agent asking twice is one row with its count).
  const asks = new Map<string, { item: WaitingItem; place: Go; count: number }>();
  for (const item of waiting.data?.items ?? []) {
    const place = placeOf(item);
    if (!place) continue;
    const key = `${place.to}:${Object.values(place.params ?? {}).join()}`;
    const had = asks.get(key);
    if (had) had.count += 1;
    else asks.set(key, { item, place, count: 1 });
  }
  const waitRows = [...asks.values()];

  const unreadDms = dms.filter((d) => d.unread > 0);
  const dmChannels = new Set(dms.map((d) => d.channelId));
  const unreadChannels = channels.filter((c) => !dmChannels.has(c.id) && looksUnread(c));
  const working = statuses.filter((s) => s.work?.state === "working");
  const inReview = reviews.filter((r) => r.status === "in_review");
  const today = new Date().toDateString();
  const todayRoutines = routines
    .filter((r) => r.nextRunAt && new Date(r.nextRunAt).toDateString() === today)
    .sort((a, b) => (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? ""));
  const empty =
    waitRows.length + unreadDms.length + unreadChannels.length + working.length + inReview.length === 0 &&
    todayRoutines.length === 0;

  // The first load: a card of rows where the lists will stand, never a blank page or "all caught up" too soon.
  const loading = waiting.isPending || dmsQuery.data === undefined || channelsQuery.data === undefined;
  const arrived = useAfterSkeleton(loading);

  return (
    <div className="lab-home">
      <header className="lab-home__header">
        <h1 className="lab-home__title">{t("lab.home.title")}</h1>
        <p className="lab-home__subtitle">{t("lab.home.subtitle")}</p>
      </header>
      {loading && (
        <SkeletonGroup label={t("common.loadingList")} className="lab-home__section">
          <Skeleton width={120} className="lab-home__ghost-title" />
          <span className="lab-home__list lab-home__ghost-list">
            {GHOST_ROWS.map((w) => (
              <span key={w} className="lab-home__row lab-home__ghost-row">
                <Skeleton shape="circle" width={28} height={28} />
                <span className="lab-home__text">
                  <Skeleton width={w} />
                </span>
              </span>
            ))}
          </span>
        </SkeletonGroup>
      )}
      <div className={cx("lab-home__lists", arrived && "ac-after-skeleton")}>
        {waitRows.length > 0 && (
          <Section title={t("lab.home.waiting")} count={waitRows.length}>
            {waitRows.map(({ item, place, count }) => {
              const agent = item.asker?.type === "agent" ? dir.agentById.get(item.asker.id) : undefined;
              const person = item.asker?.type === "user" ? dir.memberById.get(item.asker.id) : undefined;
              const ch = item.source.channelId ? channelById.get(item.source.channelId) : undefined;
              const where = ch && !dmChannels.has(ch.id) ? `# ${channelTitle(ch)}` : null;
              const question = item.question.trim();
              return (
                <Row
                  key={item.id}
                  lead={
                    agent ? (
                      <AgentAvatar agentId={agent.id} name={agent.name} size="sm" />
                    ) : person ? (
                      <Avatar name={person.name} imageUrl={person.image} size="sm" />
                    ) : undefined
                  }
                  title={agent?.name ?? person?.name ?? item.question}
                  detail={
                    item.kind === "approval"
                      ? [where, t("lab.home.reason.approval"), question].filter(Boolean).join(" · ")
                      : question || t("lab.home.reason.question")
                  }
                  badge={count > 1 ? String(count) : undefined}
                  onOpen={() => go(place)}
                />
              );
            })}
          </Section>
        )}
        {unreadDms.length + unreadChannels.length > 0 && (
          <Section title={t("lab.home.unread")} count={unreadDms.length + unreadChannels.length}>
            {unreadDms.map((d) => {
              const isAgent = d.with.type === "agent";
              const member = isAgent ? undefined : dir.memberById.get(d.with.id);
              return (
                <Row
                  key={d.channelId}
                  lead={
                    isAgent ? (
                      <AgentAvatar agentId={d.with.id} name={d.with.name} size="sm" />
                    ) : (
                      <Avatar name={d.with.name} imageUrl={member?.image} size="sm" />
                    )
                  }
                  title={isAgent ? agentName(d.with.id) || d.with.name : (member?.name ?? d.with.name)}
                  detail={
                    d.lastMessage
                      ? previewBody(t, d.lastMessage.body, d.lastMessage.meta ?? null, d.lastMessage.mediaKind)
                      : t("lab.home.agentChat")
                  }
                  badge={String(d.unread)}
                  onOpen={() =>
                    go(
                      isAgent
                        ? { to: "/org/$orgId/dm/agent/$agentId", params: { agentId: d.with.id } }
                        : { to: "/org/$orgId/dm/person/$userId", params: { userId: d.with.id } },
                    )
                  }
                />
              );
            })}
            {unreadChannels.map((c) => (
              <Row
                key={c.id}
                title={`# ${channelTitle(c)}`}
                detail={
                  c.lastMessage
                    ? previewBody(t, c.lastMessage.preview, c.lastMessage.meta ?? null, c.lastMessage.mediaKind)
                    : t("lab.home.channel")
                }
                badge={String(c.unreadCount ?? 0)}
                onOpen={() => go({ to: "/org/$orgId/c/$channelId", params: { channelId: c.id } })}
              />
            ))}
          </Section>
        )}
        {inReview.length > 0 && (
          <Section title={t("lab.home.review")} count={inReview.length}>
            {inReview.map((r) => (
              <Row
                key={r.id}
                title={r.title}
                detail={t("lab.home.inReview")}
                badge={t("lab.home.inReview")}
                onOpen={() => go({ to: "/org/$orgId/review/$reviewId", params: { reviewId: r.id } })}
              />
            ))}
          </Section>
        )}
        {working.length > 0 && (
          <Section title={t("lab.home.working")}>
            {working.map((s) => {
              const ch = s.work?.channelId ? channelById.get(s.work.channelId) : undefined;
              const where =
                ch && !dmChannels.has(ch.id) && s.work?.channelKind !== "dm"
                  ? `# ${channelTitle(ch)}`
                  : s.work?.channelName
                    ? `# ${s.work.channelName}`
                    : t("lab.home.workingNow");
              return (
                <Row
                  key={s.agentId}
                  lead={<AgentAvatar agentId={s.agentId} name={agentName(s.agentId)} size="sm" />}
                  title={agentName(s.agentId)}
                  detail={where}
                  badge={t("lab.home.workingNow")}
                  onOpen={() =>
                    go(
                      s.work?.channelId && s.work.channelKind === "channel"
                        ? { to: "/org/$orgId/c/$channelId", params: { channelId: s.work.channelId } }
                        : { to: "/org/$orgId/dm/agent/$agentId", params: { agentId: s.agentId } },
                    )
                  }
                />
              );
            })}
          </Section>
        )}
        {todayRoutines.length > 0 && (
          <Section title={t("lab.home.routines")}>
            {todayRoutines.map((r) => (
              <Row
                key={r.id}
                lead={<AgentAvatar agentId={r.agentId} name={agentName(r.agentId)} size="sm" />}
                title={r.name}
                detail={`${formatTime(i18n.language, r.nextRunAt ?? "")} · ${agentName(r.agentId)}`}
                badge={t("lab.home.scheduled")}
                onOpen={() => go({ to: "/org/$orgId/routines", search: { open: r.id } })}
              />
            ))}
          </Section>
        )}
        {empty && !loading && <p className="lab-home__empty">{t("lab.home.empty")}</p>}
      </div>
    </div>
  );
}
