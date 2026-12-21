import { type DevBridgeToolStatus, useDevComputerTools } from "@dougbot/client";
import { Button, Chip, GroupHeading, Icon, Skeleton } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import "./dev-bridge.css";

function toolChipTone(status: DevBridgeToolStatus): "done" | "waiting" | "error" | "neutral" {
  if (status.state === "ready") return status.running ? "done" : "neutral";
  if (status.state === "not_running" || status.state === "not_installed") return "waiting";
  if (status.state === "error") return "error";
  return "neutral";
}

type ToolStateKey =
  | "running"
  | "standby"
  | "not_installed"
  | "not_running"
  | "unreachable_boxed"
  | "system_mode"
  | "error";

function toolStateKey(status: DevBridgeToolStatus): ToolStateKey {
  if (status.state === "ready") return status.running ? "running" : "standby";
  return status.state;
}

/**
 * Passive "Orca e T3 Code" readiness card on `DevHome` (docs/adr/doug-0218-orca-t3-dev-bridge.md).
 * Shows whether Orca and T3 Code are ready on the selected lead's computer without starting or installing anything.
 */
export function DevComputerTools({ agentId }: { agentId: string | undefined }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const tools = useDevComputerTools(org.id, agentId, Boolean(agentId));

  if (!agentId) return null;

  const data = tools.data;
  const heading = data?.machineName
    ? `${t("devArea.bridge.title")} (${t("devArea.bridge.computer", { name: data.machineName })})`
    : t("devArea.bridge.title");

  return (
    <section className="dev-home__part" aria-label={t("devArea.bridge.title")}>
      <div className="dev-bridge-section-head">
        <GroupHeading title={heading} />
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          loading={tools.isFetching}
          onClick={() => void tools.refetch()}
        >
          {t("devArea.bridge.refresh")}
        </Button>
      </div>
      {tools.isPending ? (
        <div className="dev-bridge-tools" aria-hidden="true">
          <div className="dev-bridge-tool">
            <Skeleton width="45%" height={16} />
            <Skeleton width="75%" height={14} />
          </div>
          <div className="dev-bridge-tool">
            <Skeleton width="45%" height={16} />
            <Skeleton width="75%" height={14} />
          </div>
        </div>
      ) : !data || data.state !== "ready" ? (
        <p className="dev-bridge-tool__hint">
          {t(`devArea.bridge.computerState.${data?.state ?? "unreadable"}`, {
            name: data?.machineName ?? "",
          })}
        </p>
      ) : (
        <ul className="dev-bridge-tools">
          {data.orca && (
            <li className="dev-bridge-tool">
              <div className="dev-bridge-tool__head">
                <span className="dev-bridge-tool__name">
                  <Icon name="computer" size={16} />
                  {t("devArea.bridge.orca")}
                </span>
                <Chip tone={toolChipTone(data.orca)}>{t(`devArea.bridge.toolState.${toolStateKey(data.orca)}`)}</Chip>
              </div>
              {data.orca.version && <p className="dev-bridge-tool__meta">{data.orca.version}</p>}
              {data.orca.state !== "ready" && (
                <p className="dev-bridge-tool__hint">
                  {data.orca.state === "error" ? data.orca.why : t(`devArea.bridge.orcaHint.${data.orca.state}`)}
                </p>
              )}
              {data.orca.state === "ready" && !data.canDriveOrca && (
                <p className="dev-bridge-tool__hint">{t("devArea.bridge.orcaHint.pairerOnly")}</p>
              )}
            </li>
          )}
          {data.t3 && (
            <li className="dev-bridge-tool">
              <div className="dev-bridge-tool__head">
                <span className="dev-bridge-tool__name">
                  <Icon name="code" size={16} />
                  {t("devArea.bridge.t3")}
                </span>
                <Chip tone={toolChipTone(data.t3)}>{t(`devArea.bridge.toolState.${toolStateKey(data.t3)}`)}</Chip>
              </div>
              {data.t3.version && <p className="dev-bridge-tool__meta">{data.t3.version}</p>}
              {typeof data.t3.syncedCount === "number" && data.t3.syncedCount > 0 && (
                <p className="dev-bridge-tool__meta">
                  {t(
                    data.t3.syncedCount === 1
                      ? "devArea.bridge.t3Hint.accounts"
                      : "devArea.bridge.t3Hint.accounts_plural",
                    {
                      count: data.t3.syncedCount,
                    },
                  )}
                </p>
              )}
              {data.t3.state === "not_installed" ? (
                <p className="dev-bridge-tool__hint">{t("devArea.bridge.t3Hint.not_installed")}</p>
              ) : !data.t3.running ? (
                <p className="dev-bridge-tool__hint">{t("devArea.bridge.t3Hint.standby")}</p>
              ) : null}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
