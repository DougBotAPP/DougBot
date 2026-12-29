import { type OrgSummary, useApi, useMe } from "@dougbot/client";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { useLocaleSync } from "@dougbot/client/lib/locale-sync";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { DirectoryContext, mobileDirectory } from "@/features/shared/directory";
import { accountFailed, chooseOrg, openOrgs } from "@/lib/org-choice";
import { orgValueName, usePlace } from "@/lib/server";
import { readValueSync, writeValue } from "@/lib/storage";
import { WorkspaceAppearance } from "@/ui/theme";
import { deviceLocale, i18n, preferences, setLocale } from "./i18n";
import { useSession } from "./session";

export interface OrgState {
  /** The current organization (always set inside the app's screens). */
  orgId: string;
  org: OrgSummary | null;
  orgs: OrgSummary[];
  setOrgId: (orgId: string) => void;
}

interface OrgGate {
  /** Loading `me` or the remembered choice. */
  loading: boolean;
  /** Signed in with no workspace to open yet: none, or only one they are still setting up (`openOrgs`). */
  none: boolean;
  /**
   * `me` failed and nothing is cached (the server is down or out of reach): not "no organization", which would
   * open the first run.
   */
  unreachable: boolean;
  /** Asks for `me` again (the unreachable screen's "Tentar de novo"). */
  retry: () => Promise<unknown>;
  state: OrgState | null;
  /** Makes an organization the current one (an invitation accepted, a workspace created in the first run). */
  choose: (orgId: string) => void;
}

/** How many times `me` is asked again while signed in and still null, and how long apart (ms). */
const STALE_TRIES = 3;
const STALE_RETRY_MS = 700;

const OrgContext = createContext<OrgGate>({
  loading: true,
  none: false,
  unreachable: false,
  retry: async () => {},
  state: null,
  choose: () => {},
});

/**
 * The current organization: remembered in SecureStore for each server (ADR 0154), switched by `setOrgId` (and by a
 * push's `orgId`).
 */
export function OrgProvider({ children }: { children: ReactNode }) {
  const me = useMe();
  // The place: each server, and each account on one, remembers its own workspace.
  const server = usePlace();
  const session = useSession();
  const api = useApi();
  // The person's language here and on the server, matched once their `me` arrives (ADR 0122).
  useLocaleSync({
    user: me.data?.user,
    preferences,
    detected: deviceLocale,
    apply: (code) => {
      if (code !== i18n.language) setLocale(code);
    },
    send: (patch) => api.account.updateMe(patch),
  });
  const [rememberedState, setRememberedState] = useState<{ server: string; value: string | null }>(() => ({
    server,
    value: readValueSync(orgValueName(server)),
  }));
  const remembered = rememberedState.server === server ? rememberedState.value : readValueSync(orgValueName(server));

  // `me` answered while signed out (null) a moment before the session arrived is not "no organization": that
  // opened the first run over someone with workspaces (signing in with the web's QR code). It is still loading
  // until `me` is asked again with the session (SessionProvider does it; here a few more times while it stays
  // null, then the session itself is read again, and one the server no longer knows ends there).
  const stale = session.signedIn && me.data === null;
  const tries = useRef(0);
  const { refetch } = me;
  const { refresh } = session;
  useEffect(() => {
    if (!stale) {
      tries.current = 0;
      return;
    }
    if (me.isFetching || tries.current >= STALE_TRIES) return;
    const timer = setTimeout(() => {
      tries.current += 1;
      void refetch().then((r) => {
        if (r.data === null && tries.current >= STALE_TRIES) void refresh();
      });
    }, STALE_RETRY_MS);
    return () => clearTimeout(timer);
  }, [stale, me.isFetching, refetch, refresh]);

  // Each server remembers its own: synchronize when switching servers without async waterfall on cold start.
  useEffect(() => {
    setRememberedState((prev) =>
      prev.server === server ? prev : { server, value: readValueSync(orgValueName(server)) },
    );
  }, [server]);

  const setOrgId = useCallback(
    (orgId: string) => {
      setRememberedState({ server, value: orgId });
      void writeValue(orgValueName(server), orgId);
    },
    [server],
  );

  const orgs = useMemo(() => openOrgs(me.data?.organizations ?? []), [me.data]);
  const orgId = remembered === undefined ? null : chooseOrg(orgs, remembered);
  const unreachable = accountFailed(me.isError, me.data);
  // From the top: one still null reads the session again at the end of its tries.
  const retry = useCallback(() => {
    tries.current = 0;
    return refetch();
  }, [refetch]);
  const value = useMemo<OrgGate>(() => {
    const base = { unreachable, retry, choose: setOrgId };
    const loading = me.isPending || remembered === undefined || stale;
    if (loading || unreachable) return { ...base, loading, none: false, state: null };
    if (!orgId) return { ...base, loading: false, none: true, state: null };
    return {
      ...base,
      loading: false,
      none: false,
      state: { orgId, org: orgs.find((o) => o.id === orgId) ?? null, orgs, setOrgId },
    };
  }, [me.isPending, stale, unreachable, retry, remembered, orgId, orgs, setOrgId]);

  return <WorkspaceContext value={value}>{children}</WorkspaceContext>;
}

function WorkspaceContext({ value, children }: { value: OrgGate; children: ReactNode }) {
  const qc = useQueryClient();
  const api = useApi();
  const orgId = value.state?.orgId;
  const store = useMemo(() => (orgId ? mobileDirectory(qc, api, orgId) : null), [qc, api, orgId]);
  return (
    <OrgContext.Provider value={value}>
      <WorkspaceAppearance
        accent={value.state?.org?.chatPrefs?.accent}
        palette={value.state?.org?.chatPrefs?.palette}
        simple={simpleModeOf(value.state?.org?.chatPrefs)}
      >
        <DirectoryContext.Provider value={store}>{children}</DirectoryContext.Provider>
      </WorkspaceAppearance>
    </OrgContext.Provider>
  );
}

/**
 * One workspace, fixed: the visual board's (`prancha/`), with no session and no server. Never in the app. `org`: the
 * workspace's summary when a screen reads what the person may do there (its permissions).
 */
export function FixedOrg({
  orgId,
  org = null,
  children,
}: {
  orgId: string;
  org?: OrgSummary | null;
  children: ReactNode;
}) {
  const value = useMemo<OrgGate>(
    () => ({
      loading: false,
      none: false,
      unreachable: false,
      retry: async () => {},
      choose: () => {},
      state: { orgId, org, orgs: org ? [org] : [], setOrgId: () => {} },
    }),
    [orgId, org],
  );
  return <WorkspaceContext value={value}>{children}</WorkspaceContext>;
}

/** For the root gate: whether the organization is known yet. */
export const useOrgGate = () => useContext(OrgContext);

/** The current organization. Only inside the app's screens (the gate guarantees one). */
export function useOrg(): OrgState {
  const { state } = useContext(OrgContext);
  if (!state) throw new Error("useOrg is only available once an organization is chosen");
  return state;
}

/** Like `useOrg`, but null instead of throwing (providers that also run outside the app's screens). */
export const useOrgMaybe = (): OrgState | null => useContext(OrgContext).state;
