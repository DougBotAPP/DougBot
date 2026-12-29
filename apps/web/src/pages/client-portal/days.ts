import { addDays, ymd } from "@dougbot/ui/calendar-days";
import { addToGroup, groupBy } from "@dougbot/ui/groups";
import type { ClientNotice, ClientPost } from "./types";
import { capitalize, dayKey, type Locale, longDay, type Words } from "./words";

/** Five weeks from the previous Monday. Adjacent pages share a week. */
export function calendarDays(now: number, offset: number) {
  const date = new Date(now);
  const start = offset * 28 - 7 - ((date.getDay() + 6) % 7);
  return Array.from({ length: 35 }, (_, i) => ymd(addDays(date, start + i)));
}

export function calendarPosts<T extends Pick<ClientPost, "publishedAt" | "scheduledFor" | "status">>(
  posts: readonly T[],
) {
  const days = new Map<string, { post: T; at: Date }[]>();
  for (const post of posts) {
    const time = post.publishedAt ?? post.scheduledFor;
    if (!time || (post.status !== "approved" && post.status !== "scheduled" && post.status !== "published")) continue;
    const at = new Date(time);
    if (Number.isFinite(at.getTime())) addToGroup(days, ymd(at), { post, at });
  }
  for (const list of days.values()) list.sort((a, b) => a.at.getTime() - b.at.getTime());
  return days;
}

export function noticeDays(
  notices: readonly ClientNotice[],
  only: "all" | "unread",
  now: number,
  locale: Locale,
  w: Words,
) {
  const today = dayKey(now);
  const yesterday = ymd(addDays(new Date(now), -1));
  const groups = groupBy(notices, (n) => (only === "unread" && n.read ? undefined : dayKey(n.at)));
  return Array.from(groups, ([key, list]) => ({
    key,
    list,
    label: key === today ? w.today : key === yesterday ? w.yesterday : capitalize(longDay(locale, `${key}T12:00:00`)),
  }));
}
