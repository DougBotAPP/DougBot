import { Button } from "@dougbot/ui";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";

const LazyPortalBrandDialog = lazy(() => import("./PortalBrandDialog").then((m) => ({ default: m.PortalBrandDialog })));

export function PortalBrandButton() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>{t("portalClients.brand.title")}</Button>
      {open && (
        <Suspense fallback={null}>
          <LazyPortalBrandDialog onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
