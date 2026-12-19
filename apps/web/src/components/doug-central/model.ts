import { useDougCentral, useMe } from "@dougbot/client";
import {
  type DougCentralDecision,
  type DougCentralWorkspace,
  type MergedDougCentral,
  mergeDougCentralOverviews,
} from "@dougbot/client/lib/doug-central";
import type { DougCentralPlace } from "@dougbot/client/lib/doug-central-view";
import { DOUG_COLORS, type DougColor } from "@dougbot/ui/brand/doug-colors";
import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { useWorkspaceGroups } from "@/hooks/useWorkspaceGroups";
import type { WorkspaceGroup } from "@/lib/workspaces";

/** This page's own server and account: the only source whose decisions Doug Central acts on here. */
export const HERE = "here";

export type CentralWorkspace = DougCentralWorkspace & { source: string };
export type CentralDecision = DougCentralDecision & { source: string };

/**
 * A workspace of another account on this browser or another server of the desktop app (ADR 0183, ADR 0154): only its
 * name and unread count, as the workspace menu already shows them. Its decisions stay on its own server and open there
 * (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18: no server's page reads another account's decisions).
 */
export interface RemoteDoug {
  key: string;
  group: WorkspaceGroup;
  orgId: string;
  name: string;
  unread: number;
  color: DougColor;
  state: WorkspaceGroup["state"];
  /** Who it belongs to, under the name: the account's address or the server's name. */
  where: string;
}

export interface CentralModel {
  /** Null while the first answer hasn't come. */
  merged: MergedDougCentral | null;
  remote: RemoteDoug[];
}

/**
 * Everything Doug Central shows: this account's overview through `mergeDougCentralOverviews` (one source today, the same
 * merge a later reader of several accounts' answers goes through), then the other accounts' and servers' workspaces as
 * summaries, each in a color none of the others wears.
 */
export function useCentralModel(enabled: boolean) {
  const me = useMe().data;
  const overview = useDougCentral({ enabled });
  const groups = useWorkspaceGroups({ orgs: me?.organizations ?? [], currentOrgId: "" });
  const merged = useMemo(
    () => (overview.data ? mergeDougCentralOverviews([{ source: HERE, overview: overview.data }]) : null),
    [overview.data],
  );
  const remote = useMemo(() => remoteDougs(groups, merged?.workspaces ?? []), [groups, merged]);
  return { overview, merged, remote, prefs: overview.data?.prefs ?? me?.dougCentral ?? null };
}

export function remoteDougs(
  groups: readonly WorkspaceGroup[] | null,
  local: readonly Pick<DougCentralWorkspace, "orgId" | "color">[],
): RemoteDoug[] {
  if (!groups) return [];
  const taken = new Set<DougColor>(local.map((w) => w.color));
  const out: RemoteDoug[] = [];
  let n = 0;
  for (const g of groups) {
    if (g.here) continue;
    for (const row of g.rows) {
      const free = DOUG_COLORS.find((c) => !taken.has(c));
      const color = free ?? DOUG_COLORS[(local.length + n) % DOUG_COLORS.length] ?? "green";
      taken.add(color);
      n += 1;
      out.push({
        key: `${g.server}|${g.account?.userId ?? ""}|${row.id}`,
        group: g,
        orgId: row.id,
        name: row.name,
        unread: row.unread,
        color,
        state: g.state,
        where: g.account?.email ?? g.name,
      });
    }
  }
  return out;
}

/** Opens a decision's place in its own workspace (the conversation, the proposals, the Portal). */
export function useOpenPlace() {
  const navigate = useNavigate();
  return (place: DougCentralPlace) => {
    if (place.kind === "channel") {
      void navigate({
        to: "/org/$orgId/c/$channelId",
        params: { orgId: place.orgId, channelId: place.channelId },
        search: {
          ...(place.threadId ? { thread: place.threadId } : {}),
          ...(place.messageId && !place.threadId ? { m: place.messageId } : {}),
        },
      });
      return;
    }
    if (place.kind === "proposals") {
      void navigate({ to: "/org/$orgId/proposals", params: { orgId: place.orgId }, search: {} });
      return;
    }
    if (place.kind === "portal") {
      if (place.link && /^https?:\/\//.test(place.link)) {
        window.open(place.link, "_blank", "noopener,noreferrer");
        return;
      }
      void navigate({ to: "/org/$orgId/portal", params: { orgId: place.orgId } });
      return;
    }
    void navigate({ to: "/org/$orgId", params: { orgId: place.orgId } });
  };
}

/** The Doug's own name (what the workspace calls it), else "Doug". */
export const dougName = (w: Pick<DougCentralWorkspace, "doug"> | undefined, fallback: string) =>
  w?.doug?.name?.trim() || fallback;
