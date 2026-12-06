import { Skeleton, SkeletonGroup } from "@dougbot/ui/boot";
import { useTranslation } from "react-i18next";

/** Placeholder widths for the loading rows: varied but stable, so they don't look stamped. */
export const GHOST_NAMES = ["58%", "72%", "46%", "64%", "52%"];
const GHOST_LINES = ["84%", "66%", "78%", "58%", "70%"];

/**
 * The conversations still on their way: the Doug's tile and five rows shaped and spaced as the real ones (a 56 tile,
 * 44 faces in 60 rows), so what arrives takes their places without a jump.
 */
export function ConversationsLoading() {
  const { t } = useTranslation();
  return (
    <SkeletonGroup label={t("common.loadingList")}>
      <ConversationsGhost />
    </SkeletonGroup>
  );
}

/** The shapes alone, for a loading group of their own or inside a larger one (the workspace's, `ShellGhost`). */
export function ConversationsGhost() {
  return (
    <span className="lab-side__loading">
      <span className="lab-side__doug lab-side__ghost-doug">
        <Skeleton shape="block" width={56} height={56} className="lab-side__ghost-tile" />
        <Skeleton width={48} />
      </span>
      <span className="lab-side__section">
        {GHOST_NAMES.map((name, i) => (
          <span key={name} className="lab-side__row">
            <Skeleton shape="circle" width={44} height={44} />
            <span className="lab-side__ghost-text">
              <Skeleton width={name} />
              <Skeleton width={GHOST_LINES[i]} />
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}
