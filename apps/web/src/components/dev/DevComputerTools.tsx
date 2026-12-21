import { type DevBridgeToolStatus, useDevComputerTools } from "@dougbot/client";
import { Button, Chip, FoldRow, Icon, Skeleton } from "@dougbot/ui";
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
 * Passive, retractable "Orca e T3 Code" status strip on `DevHome` (docs/adr/doug-0218-orca-t3-dev-bridge.md).
 * Collapses to one clean line by default so Home stays focused on the request, recording, and team.
 */
export function DevComputerTools({ agentId }: { agentId: string | undefined }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const tools = useDevComputerTools(org.id, agentId, Boolean(agentId));

  if (!agentId) return null;

  const data = tools.data;
  const compactSummary = (() => {
    if (tools.isPending) return t("devArea.bridge.checking");
    if (data?.state !== "ready") {
      return t(`devArea.bridge.computerState.${data?.state ?? "unreadable"}`, {
        name: data?.machineName ?? "",
      });
    }
    const parts: string[] = [];
    if (data.orca) {
      const orcaLabel =
        data.orca.state === "ready" && data.orca.version
          ? `${t("devArea.bridge.orca")} ${data.orca.version}`
          : `${t("devArea.bridge.orca")} · ${t(`devArea.bridge.toolState.${toolStateKey(data.orca)}`)}`;
      parts.push(orcaLabel);
    }
    if (data.t3) {
      const t3Label =
        data.t3.state === "ready" && data.t3.version
          ? `${t("devArea.bridge.t3")} ${data.t3.version}`
          : `${t("devArea.bridge.t3")} · ${t(`devArea.bridge.toolState.${toolStateKey(data.t3)}`)}`;
      parts.push(t3Label);
    }
    return parts.join(" · ");
  })();

  return (
    <section className="dev-home__part" aria-label={t("devArea.bridge.title")}>
      <div className="ac-list dev-bridge__list">
        <FoldRow
          className="dev-bridge__fold"
          face={<Icon name="computer" size={16} />}
          title={<span className="dev-bridge__home-title">{t("devArea.bridge.title")}</span>}
          body={<span className="dev-bridge__home-summary">{compactSummary}</span>}
          end={data?.machineName ? <span className="dev-bridge__fold-cue">{data.machineName}</span> : undefined}
        >
          <div className="dev-bridge__drawer">
            <div className="dev-bridge-section-head">
              <span className="dev-bridge__note">
                {data?.machineName
                  ? t("devArea.bridge.computer", { name: data.machineName })
                  : t("devArea.bridge.title")}
              </span>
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
            ) : data?.state !== "ready" ? (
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
                      <Chip tone={toolChipTone(data.orca)}>
                        {t(`devArea.bridge.toolState.${toolStateKey(data.orca)}`)}
                      </Chip>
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
          </div>
        </FoldRow>
      </div>
    </section>
  );
}
