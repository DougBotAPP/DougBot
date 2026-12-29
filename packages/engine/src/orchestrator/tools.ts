import { BRAIN_EFFORTS } from "@dougbot/adapters/machine-protocol";
import { BRAIN_KINDS } from "../brains/types";
import type { ToolContext, ToolDefinition, ToolSource } from "../tools/types";
import { listOrchestratorCapabilities } from "./capabilities";
import { cancelChild, delegateTask, getTaskStatus, type OrchestratorDeps, steerChild } from "./service";
import { DELEGATION_ROLES, type DelegateTaskInput } from "./types";

const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const taskId = text(36);
const byTask = object({ taskId }, ["taskId"]);

export function createNativeOrchestratorToolSource(deps: OrchestratorDeps = {}): ToolSource {
  function tool(
    name: string,
    description: string,
    inputSchema: Record<string, unknown>,
    call: (ctx: ToolContext, input: Record<string, unknown>) => Promise<unknown>,
  ): ToolDefinition {
    return {
      name,
      description,
      inputSchema,
      scope: "",
      auditMetadataOnly: true,
      async execute(input, ctx) {
        const result = await call(ctx, input);
        return { content: JSON.stringify(result), data: { orchestration: result } };
      },
    };
  }
  const tools = [
    tool(
      "orchestrator_capabilities",
      "List usable computer accounts, models, effort levels and free task lanes.",
      object({}),
      (ctx) => listOrchestratorCapabilities(ctx.db, ctx),
    ),
    tool(
      "delegate_task",
      "Start an independent child of this agent or a teammate by handle. Give a self-contained task. Wait briefly or continue. Results return automatically.",
      object(
        {
          task: text(16000),
          agent: text(33),
          role: { type: "string", enum: DELEGATION_ROLES },
          isolation: {
            type: "string",
            enum: ["shared", "worktree"],
            description: "Worktree instructs the child to use a separate checkout.",
          },
          mode: { type: "string", enum: ["async", "wait"] },
          timeoutMs: { type: "integer", minimum: 0, maximum: 45000 },
          target: object({
            accountId: taskId,
            brain: { type: "string", enum: BRAIN_KINDS },
            model: text(120),
            effort: { type: "string", enum: BRAIN_EFFORTS },
          }),
        },
        ["task"],
      ),
      (ctx, input) => delegateTask(ctx, input as unknown as DelegateTaskInput, deps),
    ),
    tool(
      "task_status",
      "Read one child and any pending decision. Its result returns automatically.",
      byTask,
      (ctx, input) => getTaskStatus(ctx, String(input.taskId)),
    ),
    tool(
      "steer_child",
      "Send guidance to a working child. Pending decisions stay with the person.",
      object({ taskId, message: text(16000) }, ["taskId", "message"]),
      (ctx, input) => steerChild(ctx, String(input.taskId), String(input.message), deps),
    ),
    tool("cancel_child", "Stop this run's delegated task.", byTask, (ctx, input) =>
      cancelChild(ctx, String(input.taskId), deps),
    ),
  ];
  return { name: "orchestrator", tools: async (ctx) => (ctx.bridge?.taskId ? [] : tools) };
}
