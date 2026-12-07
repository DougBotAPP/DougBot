import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { InstagramPage } from "@/pages/InstagramPage";

/** Automação de DM do Instagram (comentários, DMs, trava de seguidor e links rastreados). */
export const Route = createFileRoute("/org/$orgId/instagram")({
  component: function Page() {
    return (
      <Main>
        <InstagramPage />
      </Main>
    );
  },
});
