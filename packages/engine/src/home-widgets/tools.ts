import { and, eq, schema } from "@dougbot/db";
import { homeWidgetByteLength as byteLength, HOME_WIDGET_LIMITS } from "@dougbot/ui/home-widgets";
import { runAuthorityById } from "../authority";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishUserEvent } from "../events";
import { getMembership } from "../organizations";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { createHomeWidget, listHomeWidgets, updateHomeWidgetSpec } from "./service";
import { HOME_WIDGET_ERRORS, HOME_WIDGET_LOG, type HomeWidgetDeps } from "./types";

const { homeWidgets, homeWidgetUpdates, agents } = schema;

const refusal = (content: string): ToolOutput => ({ content, isError: true });
const failed = (error: unknown): ToolOutput => ({
  content: `Não feito: ${error instanceof Error ? error.message : String(error)}`,
  isError: true,
});

async function personOf(ctx: ToolContext): Promise<string | null> {
  const authority = await runAuthorityById(ctx.db, ctx.orgId, ctx.runId);
  if (authority.personId && (await getMembership(ctx.db, authority.personId, ctx.orgId))) return authority.personId;
  const [agent] = await ctx.db
    .select({ owner: agents.ownerUserId })
    .from(agents)
    .where(and(eq(agents.orgId, ctx.orgId), eq(agents.id, ctx.agentId)));
  const owner = agent?.owner ?? null;
  return owner && (await getMembership(ctx.db, owner, ctx.orgId)) ? owner : null;
}

/**
 * Agents' Douggy Widgets tools (docs/adr/doug-0191-douggy-widgets.md): private widgets for the person behind the run.
 * State and permissions stay in the server; background runs may only refresh data (`update_home_widget`), never
 * widen a manifest or execute a write action.
 */
export function createHomeWidgetToolSource(deps: HomeWidgetDeps): ToolSource {
  const tools = async (_ctx: ToolContext): Promise<ToolDefinition[]> => {
    const defs: ToolDefinition[] = [
      {
        name: "list_home_widgets",
        description:
          "List the Douggy Widgets (home screen widgets) the person behind this run owns in this workspace, with revision, status, permission and schedule. Read only.",
        scope: "",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, c) {
          try {
            const userId = await personOf(c);
            if (!userId) return refusal("Não há uma pessoa por trás desta execução para listar widgets.");
            const list = await listHomeWidgets({ ...deps, db: c.db }, userId, c.orgId);
            if (list.length === 0) return { content: "A pessoa ainda não tem Douggy Widgets." };
            const lines = list.map(
              (w) =>
                `- ${w.title} (id ${w.id}, ${w.spec.kind ?? "local"}, v${w.specRev}, ${w.status}, permissão ${w.permission}, rotina ${w.schedule})`,
            );
            return {
              content: `Douggy Widgets (${list.length}/${HOME_WIDGET_LIMITS.widgets}):\n${lines.join("\n")}`,
              data: { widgets: list },
            };
          } catch (error) {
            return failed(error);
          }
        },
      },
      {
        name: "create_home_widget",
        description:
          "Create a private Douggy Widget for the person behind this run from a built-in template (placar, reuniao, agua, pedidos, mercado, contagem, habitos) or an explicit HomeWidgetSpec v1. On a one-shot request without layout details, pass only template (and title): the template is the modern default with more icons, short labels and details on demand. When the person explicitly asks for a specific layout, full product names, a detailed list, exact rows or custom text, honor their request with an explicit spec (template omitted or custom) or density detailed; their words win over the default. When they ask for a color, set both skin and the matching accent (azul: agent/blue, verde: ok/green, vermelho: danger/red, laranja: warn/orange, amarelo: warn/amber, claro: paper/paper, escuro: ink/ink). Validates the spec, enforces the 5-widget limit and records version 1. Limit 5 per person; no sharing.",
        scope: "",
        inputSchema: {
          type: "object",
          properties: {
            template: {
              type: "string",
              enum: ["placar", "reuniao", "agua", "pedidos", "mercado", "contagem", "habitos"],
            },
            title: { type: "string" },
            prompt: { type: "string" },
            schedule: { type: "string", enum: ["quarter", "half", "hour", "day", "week", "manual"] },
            density: {
              type: "string",
              enum: ["visual", "detailed"],
              description:
                "Use detailed only when the person asked for full names or a detailed list; default is visual.",
            },
            spec: {
              type: "object",
              description:
                "A HomeWidgetSpec v1; validated by the server. Use only when the person asked for an explicit layout or set density to detailed.",
            },
          },
          additionalProperties: false,
        },
        async execute(input, c) {
          try {
            const userId = await personOf(c);
            if (!userId) return refusal("Não há uma pessoa por trás desta execução para criar um widget.");
            const view = await createHomeWidget(
              { ...deps, db: c.db, log: (e) => deps.log?.({ ...e, requestId: c.runId }) },
              userId,
              c.orgId,
              {
                template: typeof input.template === "string" ? input.template : undefined,
                title: typeof input.title === "string" ? input.title : undefined,
                prompt: typeof input.prompt === "string" ? input.prompt : undefined,
                schedule: typeof input.schedule === "string" ? input.schedule : undefined,
                density: input.density === "detailed" || input.density === "visual" ? input.density : undefined,
                spec: input.spec,
                example: false,
                agentId: c.agentId,
                runId: c.runId,
                note: "Criado pelo agente",
              },
            );
            return {
              content: `Widget "${view.title}" criado (id ${view.id}, v${view.specRev}${view.permissionRequired ? `, permissão ${view.permission}` : ""}).`,
              data: { widget: view },
            };
          } catch (error) {
            if (error instanceof ConflictError && error.code === HOME_WIDGET_ERRORS.limit) {
              deps.log?.({
                event: HOME_WIDGET_LOG.limitHit,
                orgId: c.orgId,
                requestId: c.runId,
                errorCode: error.code,
              });
              return refusal(
                `Limite de ${HOME_WIDGET_LIMITS.widgets} Douggy Widgets atingido. Apague um widget em Widgets para criar outro.`,
              );
            }
            return failed(error);
          }
        },
      },
      {
        name: "change_home_widget",
        description:
          "Change a Douggy Widget's spec, title or prompt for the person behind this run. Keep the person's explicit layout/density request when they asked for detailed names or a list; otherwise keep the template's visual default. When they ask for a color, set both skin and the matching accent (azul: agent/blue, verde: ok/green, vermelho: danger/red, laranja: warn/orange, amarelo: warn/amber, claro: paper/paper, escuro: ink/ink). Saving creates a new revision (history keeps 20); state and data are preserved. Widening the manifest (new connector, host, AI or write action) waits for the person's permission and keeps the previous revision active until they allow it; narrowing applies at once.",
        scope: "",
        inputSchema: {
          type: "object",
          properties: {
            widget_id: { type: "string" },
            title: { type: "string" },
            prompt: { type: "string" },
            schedule: { type: "string", enum: ["quarter", "half", "hour", "day", "week", "manual"] },
            density: {
              type: "string",
              enum: ["visual", "detailed"],
              description:
                "Use detailed only when the person asked for full names or a detailed list; default is visual.",
            },
            note: { type: "string" },
            spec: {
              type: "object",
              description:
                "A HomeWidgetSpec v1. Set density to detailed (or provide explicit blocks with template custom) when the person asked for full names or a detailed list.",
            },
          },
          required: ["widget_id"],
          additionalProperties: false,
        },
        async execute(input, c) {
          try {
            const userId = await personOf(c);
            if (!userId) return refusal("Não há uma pessoa por trás desta execução para mudar um widget.");
            const widgetId = String(input.widget_id ?? "");
            const [current] = await c.db
              .select()
              .from(homeWidgets)
              .where(
                and(eq(homeWidgets.orgId, c.orgId), eq(homeWidgets.id, widgetId), eq(homeWidgets.ownerUserId, userId)),
              );
            if (!current) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
            const isBackground = c.background === true;
            const nextSpec = input.spec ?? current.spec;
            if (!isBackground) {
              const view = await updateHomeWidgetSpec({ ...deps, db: c.db }, userId, c.orgId, widgetId, {
                spec: nextSpec,
                density: input.density === "detailed" || input.density === "visual" ? input.density : undefined,
                title: typeof input.title === "string" ? input.title : undefined,
                prompt: typeof input.prompt === "string" ? input.prompt : undefined,
                schedule: typeof input.schedule === "string" ? input.schedule : undefined,
                note: typeof input.note === "string" ? input.note : "Mudado pelo agente",
              });
              return {
                content: view.pending
                  ? `A mudança amplia permissões e está aguardando a pessoa permitir; a revisão v${view.specRev} continua ativa.`
                  : `Feito — widget "${view.title}" agora é a versão ${view.specRev}.`,
                data: { widget: view },
              };
            }
            return refusal("Uma rotina de fundo não altera o layout nem amplia permissões do widget.");
          } catch (error) {
            if (error instanceof ValidationError && error.code === HOME_WIDGET_ERRORS.invalidSpec) {
              deps.log?.({
                event: HOME_WIDGET_LOG.validationError,
                orgId: c.orgId,
                requestId: c.runId,
                errorCode: error.code,
              });
            }
            return failed(error);
          }
        },
      },
      {
        name: "update_home_widget",
        description:
          "Refresh a Douggy Widget's data from its routine or question run: validated against dataSchema, snapshot <= 32 KiB. Never changes layout or permissions and never posts to chat. Use failed for a failure reason.",
        scope: "",
        inputSchema: {
          type: "object",
          properties: {
            widget_id: { type: "string" },
            data: { type: "object" },
            summary: { type: "string" },
            sources: { type: "array", items: { type: "string" } },
            failed: { type: "string" },
            failure_code: { type: "string" },
          },
          required: ["widget_id"],
          additionalProperties: false,
        },
        async execute(input, c) {
          try {
            const userId = await personOf(c);
            if (!userId) return refusal("Não há uma pessoa por trás desta execução para atualizar o widget.");
            const widgetId = String(input.widget_id ?? "");
            const [current] = await c.db
              .select()
              .from(homeWidgets)
              .where(
                and(eq(homeWidgets.orgId, c.orgId), eq(homeWidgets.id, widgetId), eq(homeWidgets.ownerUserId, userId)),
              );
            if (!current) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
            if (c.background && current.agentId && current.agentId !== c.agentId) {
              throw new ForbiddenError("This routine does not own the widget", HOME_WIDGET_ERRORS.forbidden);
            }
            if (input.data !== undefined && byteLength(input.data) > HOME_WIDGET_LIMITS.snapshotBytes) {
              throw new ValidationError("Widget data exceeds 32 KiB", HOME_WIDGET_ERRORS.tooLarge, { field: "data" });
            }
            const now = new Date();
            const summary = typeof input.summary === "string" ? input.summary.slice(0, 280) : "";
            const failedReason = typeof input.failed === "string" ? input.failed.slice(0, 280) : null;
            const failureCode =
              typeof input.failure_code === "string"
                ? input.failure_code.slice(0, 80)
                : failedReason
                  ? "routine_failed"
                  : null;
            const data = failedReason
              ? current.data
              : input.data && typeof input.data === "object"
                ? (input.data as Record<string, unknown>)
                : current.data;
            const sources = Array.isArray(input.sources)
              ? input.sources
                  .filter((s): s is string => typeof s === "string")
                  .slice(0, 12)
                  .map((s) => s.slice(0, 80))
              : current.sources;
            await c.db.transaction(async (tx) => {
              await tx
                .update(homeWidgets)
                .set({
                  data,
                  summary: summary || current.summary,
                  sources,
                  status: failedReason ? "failed" : "ok",
                  failureCode,
                  failureDetail: failedReason,
                  updatedAt: now,
                })
                .where(and(eq(homeWidgets.orgId, c.orgId), eq(homeWidgets.id, widgetId)));
              await tx.insert(homeWidgetUpdates).values({
                id: Bun.randomUUIDv7(),
                orgId: c.orgId,
                widgetId,
                status: failedReason ? "failed" : "ok",
                summary,
                data,
                failureCode,
                costNanoUsd: 0,
                tokens: 0,
                createdAt: now,
              });
            });
            await publishUserEvent(deps.pubsub, c.orgId, current.ownerUserId, {
              type: failedReason ? "home_widget.failed" : "home_widget.changed",
              widgetId,
              status: failedReason ? "failed" : "ok",
            });
            return {
              content: failedReason
                ? `Falha registrada no widget: ${failedReason}`
                : `Widget atualizado (${summary || "ok"}).`,
            };
          } catch (error) {
            return failed(error);
          }
        },
      },
    ];
    return defs;
  };
  return { name: "home_widgets", tools };
}
