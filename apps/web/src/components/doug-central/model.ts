import { type DeviceAccount, useDougCentral } from "@dougbot/client";
import { useMe } from "@dougbot/client/boot";
import {
  type DougCentralDecision,
  type DougCentralWorkspace,
  mergeDougCentralOverviews,
} from "@dougbot/client/lib/doug-central";
import type { DougCentralPlace } from "@dougbot/client/lib/doug-central-view";
import { CLOUD_SERVER, serverHost } from "@dougbot/client/lib/server";
import { DOUG_COLORS, type DougColor } from "@dougbot/ui/brand/doug-colors";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { useApi } from "@/api/context";
import { desktopListsWorkspaces, thisMac } from "@/lib/desktop-env";
import type { DesktopServerWorkspaces, DesktopWorkspace, WorkspaceGroup } from "@/lib/workspaces";

const serverLabel = (server: string) => (server === CLOUD_SERVER ? "DougBot" : serverHost(server));

function buildRemoteGroups(input: {
  here: string;
  thisComputer: boolean;
  desktop: boolean;
  accounts: DeviceAccount[];
  others: DesktopServerWorkspaces[];
}): WorkspaceGroup[] {
  const elsewhere = input.accounts.filter((a) => !a.current);
  const theirs: WorkspaceGroup[] = elsewhere.map((a) => {
    const unread = new Map(a.unread.map((u) => [u.orgId, u.unread]));
    return {
      server: input.here,
      name: serverLabel(input.here),
      cloud: input.here === CLOUD_SERVER,
      here: false,
      account: { userId: a.user.id, name: a.user.name, email: a.user.email },
      sameServer: true,
      several: elsewhere.length > 0,
      desktop: input.desktop,
      thisComputer: input.thisComputer,
      state: "ok",
      offlineSince: null,
      rows: a.organizations.map((o) => ({
        id: o.id,
        name: o.name,
        logo: o.logo ?? null,
        unread: unread.get(o.id) ?? 0,
        current: false,
      })),
    };
  });
  const others: WorkspaceGroup[] = input.others
    .filter((s) => s.server !== input.here && (!s.signedIn || s.orgs.length > 0 || (s.accounts?.length ?? 0) > 1))
    .flatMap((s): WorkspaceGroup[] => {
      const group = {
        server: s.server,
        name: serverLabel(s.server),
        cloud: s.server === CLOUD_SERVER,
        here: false,
        thisComputer: s.here === true,
        state:
          s.offlineSince !== undefined ? ("offline" as const) : s.signedIn ? ("ok" as const) : ("signedOut" as const),
        offlineSince: s.offlineSince ?? null,
        sameServer: false,
        desktop: input.desktop,
      };
      const rows = (orgs: DesktopWorkspace[]) =>
        orgs.map((o) => ({ id: o.id, name: o.name, logo: o.logo, unread: o.unread, current: false }));
      const listed = s.signedIn ? (s.accounts ?? []).filter((a) => a.orgs.length > 0) : [];
      if (listed.length === 0)
        return [{ ...group, account: null, several: false, rows: s.signedIn ? rows(s.orgs) : [] }];
      return listed.map((a) => ({
        ...group,
        account: { userId: a.userId, name: a.name, email: a.email },
        several: listed.length > 1,
        rows: rows(a.orgs),
      }));
    });
  return [...theirs, ...others];
}

/** This page's own server and account: the only source whose decisions Doug Central acts on here. */
export const HERE = "here";

export type CentralWorkspace = DougCentralWorkspace & { source: string };
export type LocalWorkspaces = ReadonlyMap<string, CentralWorkspace>;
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

/**
 * Everything Doug Central shows: this account's overview through `mergeDougCentralOverviews` (one source today, the same
 * merge a later reader of several accounts' answers goes through), then the other accounts' and servers' workspaces as
 * summaries, each in a color none of the others wears.
 */
export function useCentralModel(enabled: boolean) {
  const me = useMe().data;
  const api = useApi();
  const overview = useDougCentral({ enabled });
  const on = desktopListsWorkspaces();
  const accounts = useQuery({
    queryKey: ["me", "device-accounts"],
    queryFn: () => api.account.deviceAccounts(),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  const others = useQuery({
    queryKey: ["desktop", "workspaces"],
    queryFn: () => thisMac.workspaces(),
    enabled: on,
    staleTime: 15_000,
    refetchInterval: 60_000,
  });
  const place = useQuery({
    queryKey: ["desktop", "thisMac"],
    queryFn: () => thisMac.status(),
    enabled: on,
    staleTime: 60_000,
  });
  const groups = useMemo(() => {
    if (!on && (accounts.data?.length ?? 0) < 2) return null;
    return buildRemoteGroups({
      here: window.location.origin,
      thisComputer: place.data?.local === true,
      desktop: on,
      accounts: accounts.data ?? [],
      others: others.data ?? [],
    });
  }, [on, accounts.data, others.data, place.data?.local]);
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
      void navigate({
        to: "/org/$orgId/proposals",
        params: { orgId: place.orgId },
        search: { proposal: place.proposalId },
      });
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
