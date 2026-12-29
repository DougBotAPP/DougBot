import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { TaskManagerPage, type TaskManagerSearchState } from "@/pages/TaskManagerPage";

function todayStart(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/**
 * Gerenciador de tarefas (ADR 0128): what every agent is doing now, what each task uses, and stopping it.
 * `?agent=<id>` opens with that agent's card chosen (from its tasks' panel in a DM); `?task=<run id>` with that task's
 * panel open (from a row of a computer's line).
 */
export const Route = createFileRoute("/org/$orgId/task-manager")({
  loader: ({ context: { queryClient, api }, params: { orgId }, cause }) => {
    const working = api.working;
    const taskManager = working?.taskManager;
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined || !working || !taskManager)
      return;
    const since = todayStart();
    void queryClient.prefetchQuery({
      queryKey: [...keys.taskManager(orgId), since, true],
      queryFn: () => taskManager.call(working, orgId, since, true),
      staleTime: 1_000,
    });
  },
  validateSearch: (search: Record<string, unknown>): TaskManagerSearchState => ({
    agent: typeof search.agent === "string" && search.agent ? search.agent : undefined,
    task: typeof search.task === "string" && search.task ? search.task : undefined,
    q: typeof search.q === "string" && search.q ? search.q : undefined,
  }),
  component: function TaskManagerRoute() {
    const { agent, task, q } = Route.useSearch();
    const navigate = Route.useNavigate();
    return (
      <Main>
        <TaskManagerPage
          agent={agent}
          task={task}
          q={q}
          onTaskClosed={() => void navigate({ search: (s) => ({ ...s, task: undefined }), replace: true })}
          onSearchChange={(next: Partial<TaskManagerSearchState>) =>
            void navigate({
              replace: true,
              search: (s) => ({
                ...s,
                ...("agent" in next ? { agent: next.agent || undefined } : {}),
                ...("task" in next ? { task: next.task || undefined } : {}),
                ...("q" in next ? { q: next.q || undefined } : {}),
              }),
            })
          }
        />
      </Main>
    );
  },
});
