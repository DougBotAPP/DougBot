import { linkPillLabel, linkPillText, type LinkPill as Pill } from "@dougbot/client/lib/link-pills";
import { Icon, type IconName } from "@dougbot/ui";
import { type CSSProperties, type MouseEvent, memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { besideClick } from "@/lib/extension";

const KIND_ICON: Record<NonNullable<Pill["kind"]>, IconName> = {
  pull: "gitPull",
  merge: "gitPull",
  issue: "issue",
};

function samePill(a: Pill, b: Pill): boolean {
  return (
    a === b ||
    (a.service === b.service &&
      a.iconUrl === b.iconUrl &&
      a.brandColor === b.brandColor &&
      a.name === b.name &&
      a.ref === b.ref &&
      a.word === b.word &&
      a.kind === b.kind)
  );
}

/**
 * A bare address of a known service (`linkPill`), as a pill like a #channel's: the service's logo and a few words. It
 * stays an ordinary link: the same new tab (beside the extension's side panel, `besideClick`), the full address on hover, in its context menu and when copied
 * (`copyPillAddresses`).
 */
export const LinkPill = memo(
  function LinkPill({ href, pill }: { href: string; pill: Pill }) {
    const { t } = useTranslation();
    const mark = useMemo(
      () =>
        ({
          "--connector-icon": `url("${pill.iconUrl}")`,
          ...(pill.brandColor ? { "--connector-color": pill.brandColor } : {}),
        }) as CSSProperties,
      [pill.iconUrl, pill.brandColor],
    );
    const onClick = useCallback((e: MouseEvent<HTMLAnchorElement>) => besideClick(e, href), [href]);
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="channel-ref link-pill"
        title={href}
        aria-label={linkPillLabel(t, pill)}
        onClick={onClick}
      >
        <span className="link-pill__mark" style={mark} />
        <span className="link-pill__text">
          {pill.kind ? (
            <>
              {pill.name}{" "}
              <span className="link-pill__ref">
                <Icon name={KIND_ICON[pill.kind]} size={14} />
                {pill.ref}
              </span>
            </>
          ) : (
            linkPillText(t, pill)
          )}
        </span>
      </a>
    );
  },
  (prev, next) => prev.href === next.href && samePill(prev.pill, next.pill),
);
