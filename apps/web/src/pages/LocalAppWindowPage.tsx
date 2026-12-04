import { LocalAppView } from "@/components/local-apps/LocalAppView";

/**
 * Standalone Mini-App window page (`/local-app/$orgId/$appId`, outside the workspace/chat chrome).
 * Adapted from OpenMausBot (`src/local-app-window.tsx`, Apache-2.0).
 */
export function LocalAppWindowPage({ orgId, appId }: { orgId: string; appId: string }) {
  return <LocalAppView key={`${orgId}:${appId}`} orgId={orgId} appId={appId} standalone />;
}
