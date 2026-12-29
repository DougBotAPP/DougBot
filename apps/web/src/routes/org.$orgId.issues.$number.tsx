import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { taskSearch } from "@/lib/open-param";
import { IssuePage } from "@/pages/IssuePage";

/** One issue. `?m=<message>`: its conversation open at that message (a notice, a link). */
export const Route = createFileRoute("/org/$orgId/issues/$number")({
  loader: ({ context, params: { orgId, number }, cause }) => {
    const num = Number(number);
    if (cause === "stay" || !orgId || !Number.isFinite(num) || !Number.isInteger(num) || num <= 0) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const issues = context.api.issues;
    if (!issues?.get) return;
    void context.queryClient.prefetchQuery({
      queryKey: keys.issue(orgId, num),
      queryFn: () => issues.get(orgId, num),
    });
  },
  validateSearch: taskSearch,
  component: function Page() {
    const { number } = Route.useParams();
    return (
      <Main>
        <IssuePage key={number} number={Number(number)} />
      </Main>
    );
  },
});
