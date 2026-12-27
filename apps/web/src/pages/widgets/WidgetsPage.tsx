import { useAuthConfig } from "@dougbot/client";
import { EmptyState } from "@dougbot/ui";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";

const LazyWidgetsWorkspace = lazy(() => import("./WidgetsWorkspace").then((m) => ({ default: m.WidgetsWorkspace })));

export function WidgetsPage() {
  const { org, me } = useOrg();
  const auth = useAuthConfig();
  const { i18n } = useTranslation();
  if (auth.isLoading) return <LoadingCards count={2} />;
  if (!auth.data?.homeWidgets)
    return (
      <EmptyState
        size="page"
        icon="grid"
        title={i18n.language.startsWith("pt") ? "Widgets indisponíveis" : "Widgets unavailable"}
      />
    );
  return <WidgetsWorkspace key={org.id + me.user.id} orgId={org.id} userId={me.user.id} locale={i18n.language} />;
}

export function WidgetsWorkspace({ orgId, userId, locale }: { orgId: string; userId: string; locale: string }) {
  return (
    <Suspense fallback={<LoadingCards count={2} />}>
      <LazyWidgetsWorkspace orgId={orgId} userId={userId} locale={locale} />
    </Suspense>
  );
}
