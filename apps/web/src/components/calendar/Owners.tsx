import type { Actor } from "@dougbot/client";
import { type CalItem, itemOwners } from "@dougbot/client/lib/calendar";
import { Checkbox } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { ActorWho } from "@/components/AgentAvatar";
import { actorKey, useActors } from "@/components/actors";

const collators = new Map<string, Intl.Collator>();
function collatorFor(locale: string): Intl.Collator {
  let c = collators.get(locale);
  if (!c) {
    c = new Intl.Collator(locale);
    collators.set(locale, c);
  }
  return c;
}

/**
 * Agentes e pessoas: everyone with something in view, agents first and then people, each by how many items. A row's
 * box shows or hides their items in every view, as Google Calendar's own calendars and OpenMausBot's bots do.
 */
export function Owners({
  items,
  hidden,
  onToggle,
}: {
  items: CalItem[];
  /** Whose items are hidden, by `actorKey`. */
  hidden: ReadonlySet<string>;
  onToggle: (key: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const actors = useActors();
  const counts = new Map<string, { actor: Actor; count: number }>();
  // A task due that several have counts for each of them.
  for (const it of items) {
    for (const owner of itemOwners(it)) {
      const key = actorKey(owner);
      const prev = counts.get(key);
      if (prev) prev.count += 1;
      else counts.set(key, { actor: owner, count: 1 });
    }
  }
  const compare = collatorFor(i18n.language).compare;
  const rows = [...counts]
    .map(([key, { actor, count }]) => ({ key, actor, count, name: actors.name(actor) }))
    .sort(
      (a, b) =>
        Number(b.actor.type === "agent") - Number(a.actor.type === "agent") ||
        b.count - a.count ||
        compare(a.name, b.name),
    );
  if (rows.length === 0) return null;
  return (
    <section className="cal-side__section" aria-label={t("calendar.owners")}>
      <h2 className="cal-side__title">{t("calendar.owners")}</h2>
      <ul className="cal-owners">
        {rows.map(({ key, actor, count, name }) => {
          const id = `cal-owner-${key}`;
          return (
            <li key={key} className="cal-owner" data-off={hidden.has(key) || undefined}>
              <Checkbox
                id={id}
                checked={!hidden.has(key)}
                onCheckedChange={() => onToggle(key)}
                aria-label={t("calendar.showOwner", { name })}
              />
              <label htmlFor={id} className="cal-owner__label">
                <span className="cal-owner__name">
                  <ActorWho actor={actor} name={name} />
                </span>
                <span className="cal-owner__count tabular">{count}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
