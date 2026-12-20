import { createFileRoute } from "@tanstack/react-router";
import { useOrg } from "@/components/org-context";
import { CookingPage } from "@/pages/CookingPage";

const id = (value: unknown) => (typeof value === "string" && /^[a-z0-9_-]{1,128}$/i.test(value) ? value : undefined);
export const Route = createFileRoute("/org/$orgId/cooking")({
  validateSearch: (
    input: Record<string, unknown>,
  ): { project?: string; mission?: string; returnToTasks?: boolean } => ({
    project: id(input.project),
    mission: id(input.mission),
    returnToTasks: input.returnToTasks === true || undefined,
  }),
  component: function Cooking() {
    const { org, me } = useOrg();
    const navigate = Route.useNavigate();
    return (
      <main className="shell__main">
        <CookingPage
          key={`${org.id}:${me.user.id}`}
          {...Route.useSearch()}
          go={(project, mission) =>
            void navigate({ search: (previous) => ({ project, mission, returnToTasks: previous.returnToTasks }) })
          }
        />
      </main>
    );
  },
});
