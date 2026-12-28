import {
  type ConnectionStatus,
  catchUpWorkspace,
  keys,
  type Me,
  RealtimeConnection,
  realtimeUrl,
} from "@dougbot/client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AppState, type AppStateStatus } from "react-native";
import { useCallActive } from "@/features/call/active";
import { lastCookie, readCookie } from "@/lib/auth";
import { serverUrl } from "@/lib/server";
import { createSocketFactory } from "@/lib/socket";
import { useOrgMaybe } from "./org";

export interface RealtimeState {
  /** The organization's WebSocket (null while signed out, without an organization, or in the background). */
  connection: RealtimeConnection | null;
  status: ConnectionStatus;
}

const RealtimeContext = createContext<RealtimeState>({ connection: null, status: "idle" });

const refreshAll = (qc: QueryClient) => void catchUpWorkspace(qc, true);

/**
 * Whether an AppState transition keeps the workspace WebSocket alive.
 * Transient iOS `"inactive"` states (Notification Center, Control Center, Face ID, system sheets)
 * preserve the prior state so an active session never tears down its socket or triggers a
 * `catchUpWorkspace` refetch storm, while a backgrounded session stays disconnected until `"active"`.
 */
export function nextRealtimeForeground(prev: boolean, next: AppStateStatus): boolean {
  if (next === "background") return false;
  if (next === "active") return true;
  return prev;
}

/** Deduplicates `RealtimeState` object identity when connection and status are unchanged. */
export function nextRealtimeState(
  prev: RealtimeState,
  connection: RealtimeConnection | null,
  status: ConnectionStatus,
): RealtimeState {
  if (prev.connection === connection && prev.status === status) return prev;
  return { connection, status };
}

/**
 * One WebSocket per organization (`/api/ws?orgId=`), with the session cookie and the app header on the
 * upgrade. It closes only in the background (staying open across transient iOS `inactive` states) and
 * opens again (with a fresh cookie) when the app comes back; after a reconnect the screens' data is
 * refetched (realtime is best effort, the database is the truth).
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const org = useOrgMaybe();
  const orgId = org?.orgId ?? null;
  const queryClient = useQueryClient();
  const { i18n } = useTranslation();
  const [foreground, setForeground] = useState(() => AppState.currentState !== "background");
  // A voice call keeps the socket in the background: its signals and pings go on it (the phone app's calls).
  const inCall = useCallActive();
  const active = foreground || inCall;
  const [state, setState] = useState<RealtimeState>({ connection: null, status: "idle" });
  // The organization whose socket opened before: one opened again for it, back from the background, is a reconnect.
  const opened = useRef<string | null>(null);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setForeground((prev) => nextRealtimeForeground(prev, s)));
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!orgId || !active) {
      setState((prev) => nextRealtimeState(prev, null, "idle"));
      return;
    }
    let stopped = false;
    let connection: RealtimeConnection | null = null;
    const offs: (() => void)[] = [];
    void readCookie().then(() => {
      if (stopped) return;
      const c = new RealtimeConnection({
        url: realtimeUrl(serverUrl(), orgId),
        createSocket: createSocketFactory(lastCookie),
        // The agent's browser stays base64 on this socket (ADR 0040 §7.1): React Native hands a binary message to JS
        // as base64 decoded in JS, and the image view takes the server's base64 as a data: URL with no pass of its own.
        browserFrameSockets: false,
      });
      connection = c;
      let first = true;
      offs.push(
        c.onStatus((status) => {
          setState((prev) => nextRealtimeState(prev, c, status));
          if (status !== "open" || !first) return;
          first = false;
          // Nothing reached the app while its socket was closed in the background: as after a reconnect, every
          // screen reads again, not only the conversations.
          if (opened.current === orgId) refreshAll(queryClient);
          opened.current = orgId;
        }),
      );
      offs.push(c.onReconnect(() => refreshAll(queryClient)));
      // Taken out of the workspace: said plainly (not when it was their own doing, `membership_ended`), then `me` without it opens another one (or the first run).
      offs.push(
        c.onError((code) => {
          if (code === "membership_ended") void queryClient.invalidateQueries({ queryKey: keys.me });
          if (code !== "membership_revoked") return;
          const name = queryClient.getQueryData<Me>(keys.me)?.organizations.find((o) => o.id === orgId)?.name ?? "";
          Alert.alert(i18n.t("members.remove.goneTitle", { org: name }), i18n.t("members.remove.goneText"));
          void queryClient.invalidateQueries({ queryKey: keys.me });
        }),
      );
      c.start();
      setState((prev) => nextRealtimeState(prev, c, c.status));
    });
    return () => {
      stopped = true;
      for (const off of offs) off();
      connection?.stop();
    };
  }, [orgId, active, queryClient, i18n]);

  return <RealtimeContext.Provider value={state}>{children}</RealtimeContext.Provider>;
}

/** `{ connection, status }`: subscribe to channels with `connection.subscribe(channelId, listener)`. */
export const useRealtime = () => useContext(RealtimeContext);
