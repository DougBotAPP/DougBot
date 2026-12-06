import { BootEmptyState, Button } from "@dougbot/ui/boot";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";

const LazyDougLost = lazy(() => import("@dougbot/ui/components/doug-scenes").then((m) => ({ default: m.DougLost })));

export function NotFoundScreen() {
  const { t } = useTranslation();
  return (
    <div className="page page--mid">
      <header className="page__header">
        <h1 className="page-title">{t("empty.notFoundTitle")}</h1>
      </header>
      <BootEmptyState
        art={
          <Suspense fallback={null}>
            <LazyDougLost />
          </Suspense>
        }
        actions={
          <Button asChild>
            <Link to="/">{t("empty.goHome")}</Link>
          </Button>
        }
      >
        {t("empty.notFoundText")}
      </BootEmptyState>
    </div>
  );
}
