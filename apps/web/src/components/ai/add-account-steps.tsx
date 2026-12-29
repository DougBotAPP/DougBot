import { Button, cx, Icon, InfoHint } from "@dougbot/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { inDesktopApp } from "@/lib/desktop";
import { openPopup } from "@/lib/popup";

/**
 * A step: its number on the title's line, the text under it, its button (or the wait) under its words, on the text's
 * column. Unnumbered where each step shows only once the one before it is done (Claude's sign-in, then its code): a
 * lone 1 counts nothing.
 */
export function Step({ n, children, side }: { n?: number; children: ReactNode; side?: ReactNode }) {
  return (
    <div className={cx("agp-addacct__step", n !== undefined && "ac-iconline")}>
      {n !== undefined && <i aria-hidden="true">{n}</i>}
      <span className="agp-addacct__text">{children}</span>
      {side}
    </div>
  );
}

/**
 * A step's title, its ⓘ right after it when it has one (outside the label, so pressing it never reaches the field);
 * `htmlFor`: the title names that field, which the hint (`hintId`) then also describes.
 */
export function StepTitle({
  title,
  hint,
  htmlFor,
  hintId,
}: {
  title: string;
  hint?: ReactNode;
  htmlFor?: string;
  hintId?: string;
}) {
  const { t } = useTranslation();
  const b = <b>{title}</b>;
  const label = htmlFor ? <label htmlFor={htmlFor}>{b}</label> : b;
  if (!hint) return label;
  return (
    <span className="ac-hintline">
      {label}
      <InfoHint name={t("common.about", { label: title })} id={hintId}>
        {hint}
      </InfoHint>
    </span>
  );
}

/** A maker's own page (a sign-in, its settings, where a key is made), opened from the click in a window of its own. */
export function OpenPage({
  href,
  primary,
  onOpened,
  children,
}: {
  href: string;
  primary?: boolean;
  onOpened?: () => void;
  children: ReactNode;
}) {
  return (
    <Button asChild size="sm" variant={primary ? "primary" : "default"}>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        // In a dialog, the desktop app's link routing (lib/desktop.ts) takes the click before React's `onClick`. The
        // app opens no popup (its window.open goes to the browser and returns null): the link itself goes there, once.
        onClickCapture={(e) => {
          if (!inDesktopApp() && openPopup(href)) e.preventDefault();
          onOpened?.();
        }}
      >
        <Icon name="external" size={14} />
        {children}
      </a>
    </Button>
  );
}
