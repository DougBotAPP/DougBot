import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { inDesktopApp, onDesktopIdle } from "@/lib/desktop-env";

/** Preload each first DM route once per workspace. A canceled idle job has not warmed anything. */
export function useWarmDesktopDmRoutes(orgId: string, firstAgentId?: string, firstPersonId?: string) {
  const router = useRouter();
  const warmed = useRef<{ org: string; agent: boolean; person: boolean } | null>(null);
  useEffect(() => {
    if (!inDesktopApp()) return;
    const state = warmed.current?.org === orgId ? warmed.current : { org: orgId, agent: false, person: false };
    warmed.current = state;
    if ((state.agent || !firstAgentId) && (state.person || !firstPersonId)) return;
    return onDesktopIdle(() => {
      if (firstAgentId && !state.agent) {
        state.agent = true;
        void router
          .preloadRoute({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId, agentId: firstAgentId } })
          .catch(() => {});
      }
      if (firstPersonId && !state.person) {
        state.person = true;
        void router
          .preloadRoute({ to: "/org/$orgId/dm/person/$userId", params: { orgId, userId: firstPersonId } })
          .catch(() => {});
      }
    });
  }, [orgId, router, firstAgentId, firstPersonId]);
}
