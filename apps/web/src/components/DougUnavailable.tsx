import type { DougTeamUnavailable } from "@dougbot/client";
import { dougUnavailableKey } from "@dougbot/client/lib/team-plan";
import { Alert, Button } from "@dougbot/ui";
import { useTranslation } from "react-i18next";

/**
 * The Doug team on a server that should offer it and can't for now
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): where the team would be listed, why it isn't, and a
 * way to try again, never left out in silence.
 */
export function DougUnavailable({
  unavailable,
  asking,
  onRetry,
  block,
}: {
  unavailable: DougTeamUnavailable;
  asking: boolean;
  onRetry: () => void;
  /** The button over the whole width, as the first run's. */
  block?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="doug-away">
      <Alert tone="neutral">
        <b>{t("dougTeam.unavailable.title")}.</b> {t(dougUnavailableKey(unavailable.cause))}
      </Alert>
      <Button type="button" size={block ? undefined : "sm"} block={block} loading={asking} onClick={onRetry}>
        {t("common.retry")}
      </Button>
    </div>
  );
}
