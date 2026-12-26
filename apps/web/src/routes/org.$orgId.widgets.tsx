import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { WidgetsPage } from "@/pages/widgets/WidgetsPage";

export const Route = createFileRoute("/org/$orgId/widgets")({
  component: function WidgetsRoute() {
    return (
      <Main widgetsPage>
        <WidgetsPage />
      </Main>
    );
  },
});
