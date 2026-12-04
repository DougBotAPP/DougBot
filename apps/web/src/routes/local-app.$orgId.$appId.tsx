import { useMe } from "@dougbot/client";
import { membershipIn } from "@dougbot/client/lib/guards";
import { createFileRoute } from "@tanstack/react-router";
import { requireUserIn } from "@/app/guards";
import { DesktopDragStrip } from "@/components/DesktopWindow";
import { NotMember } from "@/components/NotMember";
import { OrgProvider } from "@/components/org-context";
import { SuspendedScreen } from "@/components/Standing";
import { inDesktopApp } from "@/lib/desktop";
import { LocalAppWindowPage } from "@/pages/LocalAppWindowPage";
import { RealtimeProvider } from "@/realtime/context";

/**
 * Top-level standalone Mini-App window route (`/local-app/$orgId/$appId`):
 * renders outside `/org/$orgId/*` without workspace sidebar or chat chrome.
 */
export const Route = createFileRoute("/local-app/$orgId/$appId")({
  beforeLoad: async ({ context, location, params }) => {
    const me = await requireUserIn(context, location.href, params.orgId);
    return { me };
  },
  component: StandaloneLocalAppRoute,
});

function StandaloneLocalAppRoute() {
  const loaded = Route.useRouteContext();
  const { orgId, appId } = Route.useParams();
  const me = useMe().data ?? loaded.me;
  const membership = membershipIn(me, orgId);
  const strip = inDesktopApp() && <DesktopDragStrip />;

  if (!membership) return <NotMember me={me} orgId={orgId} removedFrom={null} strip={strip} />;

  if (membership.standing?.state === "suspended") {
    return (
      <OrgProvider org={membership} me={me}>
        <RealtimeProvider orgId={membership.id}>
          {strip}
          <SuspendedScreen org={membership} me={me} />
        </RealtimeProvider>
      </OrgProvider>
    );
  }

  return (
    <OrgProvider org={membership} me={me}>
      <RealtimeProvider orgId={membership.id}>
        <LocalAppWindowPage orgId={membership.id} appId={appId} />
      </RealtimeProvider>
    </OrgProvider>
  );
}
