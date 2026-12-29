import { Button, type IconName, Input, isApple, Popover } from "@dougbot/ui";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";

export const keep = (e: { preventDefault(): void }) => e.preventDefault();

/** A shortcut as the platform writes it ("⌘⌥1", "Ctrl+Alt+1") and as `aria-keyshortcuts` names it. */
export function toolKeys(key: string, mods: { shift?: boolean; alt?: boolean } = {}) {
  const apple = isApple();
  const shown = apple
    ? `⌘${mods.alt ? "⌥" : ""}${mods.shift ? "⇧" : ""}${key}`
    : `Ctrl+${mods.alt ? "Alt+" : ""}${mods.shift ? "Shift+" : ""}${key}`;
  const aria = `${apple ? "Meta" : "Control"}+${mods.alt ? "Alt+" : ""}${mods.shift ? "Shift+" : ""}${key}`;
  return { shown, aria };
}

export function toolButton(onDone?: () => void) {
  return (
    icon: IconName,
    name: string,
    run: () => void,
    opts: { pressed?: boolean; disabled?: boolean; shortcut?: { shown: string; aria: string } } = {},
  ) => (
    <Button
      size="sm"
      variant="ghost"
      iconOnly
      icon={icon}
      aria-label={name}
      title={opts.shortcut ? `${name} (${opts.shortcut.shown})` : name}
      aria-keyshortcuts={opts.shortcut?.aria}
      aria-pressed={opts.pressed}
      disabled={opts.disabled}
      onMouseDown={keep}
      onClick={
        onDone
          ? () => {
              run();
              onDone();
            }
          : run
      }
    />
  );
}

/** The link of the words chosen in the text: an address field, Apply and Remove. */
export function LinkButton({
  editor,
  current,
  disabled,
  open,
  onOpenChange,
  onLink,
  onDone,
  shortcut,
}: {
  editor: "slides" | "doc";
  current: string | null;
  disabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLink: (href: string | null) => void;
  onDone: () => void;
  shortcut: ReturnType<typeof toolKeys>;
}) {
  const { t } = useTranslation();
  const title = editor === "doc" ? t("live.doc.link.title") : t("live.slides.tools.link");
  const [href, setHref] = useState("");
  const [was, setWas] = useState(false);
  // The field starts with the link already there, each time it opens.
  if (open !== was) {
    setWas(open);
    if (open) setHref(current ?? "");
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onOpenChange(false);
    onLink(href.trim() || null);
  };
  return (
    <Popover
      label={title}
      side="bottom"
      className="sl-pop"
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) onDone();
      }}
      trigger={
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="link"
          aria-label={title}
          title={`${title} (${shortcut.shown})`}
          aria-keyshortcuts={shortcut.aria}
          aria-pressed={!!current}
          disabled={disabled}
          onMouseDown={keep}
        />
      }
    >
      <form className="sl-link" onSubmit={submit}>
        <Input
          value={href}
          placeholder={editor === "doc" ? t("live.doc.link.placeholder") : t("live.slides.link.placeholder")}
          aria-label={editor === "doc" ? t("live.doc.link.address") : t("live.slides.link.address")}
          onChange={(e) => setHref(e.target.value)}
        />
        <div className="sl-link__acts">
          {current && (
            <Button
              size="sm"
              onClick={() => {
                onOpenChange(false);
                onLink(null);
              }}
            >
              {editor === "doc" ? t("live.doc.link.remove") : t("live.slides.link.remove")}
            </Button>
          )}
          <Button size="sm" variant="primary" type="submit" disabled={!href.trim()}>
            {editor === "doc" ? t("live.doc.link.apply") : t("live.slides.link.apply")}
          </Button>
        </div>
      </form>
    </Popover>
  );
}
