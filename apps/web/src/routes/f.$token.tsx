import { createFileRoute } from "@tanstack/react-router";
import { ScrollTestPage } from "@/pages/ScrollTestPage";

/**
 * A scroll test's feed (docs/adr/doug-0191-scroll-test.md): no account, the link's token the whole of the access
 * (`/f/<token>`). It reads `/f/api/<token>` and never touches the app's signed-in API.
 */
export const Route = createFileRoute("/f/$token")({
  component: function ScrollTest() {
    return <ScrollTestPage token={Route.useParams().token} />;
  },
});
