import type { Message } from "@dougbot/client";
import { mentionsReader } from "@dougbot/client/lib/everyone";
import { joinNames } from "@dougbot/client/lib/format";
import { isMediaAfterReply } from "@dougbot/client/lib/media";
import type { TFunction } from "i18next";
import type { timelineIndex } from "./run-slots";

type Timeline = ReturnType<typeof timelineIndex>;

/**
 * Scrolled up while things arrive: a "Novas" divider before the first unseen message, and the round button at the
 * top right counts them (in red when one mentions me); its label says who spoke ("2 novas · Marina e Ada ·
 * Theo escrevendo"). A click goes to the end; a catch-up while away lands on the divider when it is far. The sticker
 * or GIF an agent adds after its reply (ADR 0091) is never news of its own: it neither counts nor opens the divider.
 */

/** From `fromKey` to the end: how many someone else wrote, their authors in order, whether one @mentions me. */
export function unseenOf({ items, keys }: Timeline, fromKey: string | null, meId: string, myHandle?: string) {
  const authors: Message["author"][] = [];
  let count = 0;
  let mentionsMe = false;
  if (!fromKey) return { count, authors, mentionsMe };
  const at = keys.get(fromKey);
  if (at === undefined) return { count, authors, mentionsMe };
  const seen = items.length - at > 12 ? new Map<Message["author"]["type"], Set<string | null>>() : null;
  for (let i = at; i < items.length; i++) {
    const item = items[i];
    if (item?.kind !== "message" || isMediaAfterReply(item.message.meta)) continue;
    const a = item.message.author;
    if (a.type === "person" && a.id === meId) continue;
    count++;
    if (!mentionsMe) mentionsMe = mentionsReader(item.message, myHandle);
    if (seen) {
      const ids = seen.get(a.type);
      if (ids?.has(a.id)) continue;
      if (ids) ids.add(a.id);
      else seen.set(a.type, new Set([a.id]));
    } else if (authors.some((x) => x.type === a.type && x.id === a.id)) continue;
    authors.push(a);
  }
  return { count, authors, mentionsMe };
}

/** The first row after `previousLastKey` (where the divider goes), or null when nothing is new. */
export function firstNewKey({ items, keys }: Timeline, previousLastKey: string | undefined) {
  if (previousLastKey === undefined) return null;
  const at = keys.get(previousLastKey);
  if (at === undefined) return null;
  for (let i = at + 1; i < items.length; i++) {
    const item = items[i];
    if (item?.kind === "message" && !isMediaAfterReply(item.message.meta)) return item.key;
  }
  return null;
}

/**
 * The reply highest up of these runs, whose blocks just went (`lastByRun`: each run's last message), that wasn't among
 * the rows before (`before`, their keys): placed before its post (`PLACE_KEPT_MS`), it can land above rows that came
 * after it. A run that ended with nothing more to say leaves its earlier message, already read. Null
 * when none is here.
 */
export function landedKey(
  { keys, lastByRun }: Timeline,
  runIds: ReadonlySet<string>,
  before: Pick<ReadonlySet<string>, "has">,
) {
  let first = Infinity;
  let result: string | null = null;
  for (const id of runIds) {
    const key = lastByRun.get(id);
    if (key === undefined || before.has(key)) continue;
    const at = keys.get(key);
    if (at !== undefined && at < first) {
      first = at;
      result = key;
    }
  }
  return result;
}

/** The higher of the two divider candidates. Preserve the existing one when both are gone. */
export function earlierKey({ keys }: Timeline, a: string | null, b: string | null) {
  if (!a || !b) return a ?? b;
  return (keys.get(b) ?? Infinity) < (keys.get(a) ?? Infinity) ? b : a;
}

/** "2 novas", "Marina e Ada" (or "Marina, Ada e mais 2"), "Theo escrevendo", "mencionaram você": what applies. */
export function pillParts(t: TFunction, count: number, names: string[], writing: string[], mentionsMe = false) {
  const said =
    names.length === 0
      ? ""
      : names.length <= 2
        ? joinNames(names, t)
        : t("channel.newPill.more", { names: names.slice(0, 2).join(", "), count: names.length - 2 });
  return [
    count > 0 ? t("channel.newPill.count", { count }) : "",
    said,
    ...writing.map((name) => t("channel.newPill.writing", { name })),
    mentionsMe ? t("channel.newPill.mentionsYou") : "",
  ].filter(Boolean);
}

/** The divider is far from the end (more than 1.2 screens): the pill goes to it, not to the bottom. */
export const dividerIsFar = (dividerTop: number, scrollHeight: number, clientHeight: number) =>
  scrollHeight - dividerTop > clientHeight * 1.2;
