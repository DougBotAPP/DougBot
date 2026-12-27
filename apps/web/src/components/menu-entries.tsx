import { MenuHeading, MenuItem, MenuReactions, MenuSeparator } from "@dougbot/ui";
import type { MenuEntry } from "@/lib/context-menu";

/** Entries as our menu's items: standalone leaf so menus don't pull `DesktopMenus` into routes like `/team`. */
export function MenuEntries({ entries, onRun }: { entries: MenuEntry[]; onRun?: () => void }) {
  const run = (fn: () => void) => () => {
    onRun?.();
    fn();
  };
  return entries.map((e, i) => {
    const key = e.kind === "item" ? e.id : `${e.kind}-${i}`;
    if (e.kind === "separator") return <MenuSeparator key={key} />;
    if (e.kind === "header") return <MenuHeading key={key}>{e.label}</MenuHeading>;
    if (e.kind === "reactions") {
      const { pick, more } = e;
      return (
        <MenuReactions
          key={key}
          label={e.label}
          emojis={e.emojis}
          onPick={(emoji) => run(() => pick(emoji))()}
          more={more && { label: more.label, onSelect: run(more.run) }}
        />
      );
    }
    return (
      <MenuItem key={key} icon={e.icon} danger={e.danger} disabled={e.disabled} onSelect={run(e.run)}>
        {e.label}
      </MenuItem>
    );
  });
}
