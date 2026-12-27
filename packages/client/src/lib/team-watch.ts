import type { TFunction } from "i18next";
import type { AppNotification } from "../api/types";
import { namesText } from "./format";

const TEAM_WATCH_CAUSES = [
  "sign_in",
  "connector",
  "mailbox",
  "database",
  "budget_out",
  "budget_low",
  "computer",
] as const;

/**
 * What the right hand found wrong (ADR 0177 §1), in the reader's language: the notice's headline, its names as a list
 * in words ("Slack, Notion e mais 1 precisam ser reconectados."). A cause this build doesn't know keeps the server's
 * own sentence. Null for any other notice.
 */
export function teamWatchLine(t: TFunction, n: Pick<AppNotification, "kind" | "count" | "latest">): string | null {
  if (n.kind !== "team_watch") return null;
  const names = n.latest.names ?? [];
  const cause = TEAM_WATCH_CAUSES.find((c) => c === n.latest.reason) ?? null;
  const text = n.latest.text ?? "";
  if (!cause || names.length === 0) return text;
  const count = Math.max(n.count, names.length);
  const say = t as unknown as (key: string, values: Record<string, unknown>) => string;
  return say(`notifications.teamWatch.${cause}`, {
    names: namesText(t, names, names.length, count),
    count,
    defaultValue: text,
  });
}
