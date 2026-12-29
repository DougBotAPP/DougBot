import type { TFunction } from "i18next";
import { useMemo } from "react";
import { useApiChange } from "../api/api-hooks";
import { useCatalog, useConnections } from "../api/feature-queries";
import { invalidate, keys } from "../api/keys";
import { useCustomServers } from "../api/queries";
import { type AccessResource, type Level, saveLevels } from "./access-levels";
import { type ConnectedItem, connectedItems, itemName } from "./connected";

export function useConnectedById(orgId: string) {
  const catalog = useCatalog().data?.connectors;
  const connections = useConnections(orgId).data;
  const servers = useCustomServers(orgId).data;
  return useMemo(
    () => new Map(connectedItems(connections ?? [], servers ?? [], catalog ?? []).map((item) => [item.id, item])),
    [connections, servers, catalog],
  );
}

export function resourceName(t: TFunction, r: AccessResource, items: ReadonlyMap<string, ConnectedItem>) {
  if (!r.connectionId)
    return (t as unknown as (key: string, options: { defaultValue: string }) => string)(`access.area.${r.area}`, {
      defaultValue: r.label,
    });
  const item = items.get(r.connectionId);
  return item ? itemName(t, item) : r.label;
}

/** Read the latest grants, save once and refresh the agent's scopes. */
export function useSetLevels(orgId: string) {
  return useApiChange(
    (api, { agentId, changes }: { agentId: string; changes: Record<string, Level> }) =>
      saveLevels(api, orgId, agentId, changes),
    (qc, saved, { agentId }) => {
      qc.setQueryData(keys.agentAccess(orgId, agentId), saved);
      invalidate(qc, keys.scopes(orgId, agentId));
    },
  );
}
