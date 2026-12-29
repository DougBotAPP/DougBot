import { useCatalog, useConnections, useCustomServers } from "@dougbot/client";
import { connectedItems, personalAllowed } from "@dougbot/client/lib/connected";
import { can } from "@dougbot/client/lib/permissions";
import { connectorName } from "@dougbot/client/lib/scopes";
import { Button, GroupHeading, Icon } from "@dougbot/ui";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FlowState } from "@/components/ConnectFlow";
import { ConnectorIcon } from "@/components/connector-icon";
import { useOrg } from "@/components/org-context";

const LazyConnectFlow = lazy(() => import("@/components/ConnectFlow").then((m) => ({ default: m.ConnectFlow })));

/** Where the code lives, and where it goes up: what a request here uses most. */
const DEV_CONNECTORS = ["github", "vercel", "cloudflare-bindings"] as const;
/** Cloudflare's servers are several in the catalog, one service to a person here. */
const SHORT: Record<string, string> = { "cloudflare-bindings": "Cloudflare" };

/** "Conexões": GitHub, Vercel and Cloudflare, each one connected right here. */
export function DevLinks() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const catalog = useCatalog();
  const connections = useConnections(org.id);
  const servers = useCustomServers(org.id);
  const [flow, setFlow] = useState<FlowState | null>(null);
  const [everOpened, setEverOpened] = useState(false);
  if (flow !== null && !everOpened) setEverOpened(true);
  const defs = catalog.data?.connectors ?? [];
  const items = connectedItems(connections.data ?? [], servers.data ?? [], defs);
  const admin = can(org, "manage_connectors");
  const shown = DEV_CONNECTORS.flatMap((id) => defs.find((d) => d.id === id) ?? []);
  // Said only once it is known: a connected service never flashes as one to connect.
  if (shown.length === 0 || connections.isPending || servers.isPending) return null;
  return (
    <section className="dev-home__part">
      <GroupHeading title={t("devArea.links.title")} />
      <ul className="dev-links">
        {shown.map((def) => {
          const name = SHORT[def.id] ?? connectorName(t, def);
          const mine = items.filter((i) => i.def?.id === def.id);
          const item = mine.find((i) => !i.needsReconnect) ?? mine[0];
          const may = admin || personalAllowed(def.id);
          return (
            <li key={def.id} className="dev-link">
              <ConnectorIcon def={def} label={name} />
              <b>{name}</b>
              {item && !item.needsReconnect ? (
                <span className="dev-link__on ac-iconline">
                  <Icon name="check" size={14} />
                  {t("devArea.links.connected")}
                </span>
              ) : may ? (
                <Button
                  size="sm"
                  aria-label={t(item ? "devArea.links.reconnect" : "devArea.links.connect", { name })}
                  onClick={() =>
                    setFlow({ step: 0, def, personal: !admin, ...(item ? { mode: "reconnect" as const, item } : {}) })
                  }
                >
                  {t(item ? "connectors.detail.reconnect" : "actionCard.connect")}
                </Button>
              ) : (
                <span className="dev-link__ask">{t("devArea.links.ask")}</span>
              )}
            </li>
          );
        })}
      </ul>
      {everOpened && (
        <Suspense fallback={null}>
          <LazyConnectFlow
            flow={flow}
            onChange={setFlow}
            onClose={() => setFlow(null)}
            returnTo={`/org/${org.id}/dev`}
          />
        </Suspense>
      )}
    </section>
  );
}
