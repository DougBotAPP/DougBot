import { and, eq, schema } from "@dougbot/db";
import { homeWidgetByteLength as byteLength, HOME_WIDGET_LIMITS } from "@dougbot/ui/home-widgets";
import { runAuthorityById } from "../authority";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishUserEvent } from "../events";
import { getMembership } from "../organizations";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { connectedAppsGuide, type HomeWidgetConnectedApp } from "./connectors";
import { createHomeWidget, listHomeWidgets, updateHomeWidgetSpec } from "./service";
import { HOME_WIDGET_ERRORS, HOME_WIDGET_LOG, type HomeWidgetDeps, type HomeWidgetView } from "./types";

const { homeWidgets, homeWidgetUpdates, agents } = schema;

const refusal = (content: string): ToolOutput => ({ content, isError: true });
const failed = (error: unknown): ToolOutput => ({
  content: `Não feito: ${error instanceof Error ? error.message : String(error)}`,
  isError: true,
});

const connectorInputSchema = {
  type: "object",
  description:
    'App conectado a usar neste widget (1 app por widget, somente leitura nesta versão). Ex.: { id: "<id do app listado na descrição>", scope: "read" }. Use o id ou o nome exato de um app conectado.',
  properties: {
    id: { type: "string", description: "Id (ou nome) do app conectado listado na descrição desta ferramenta" },
    app: { type: "string", description: "Opcional: nome do app conectado" },
    label: { type: "string", description: "Opcional: nome do app conectado" },
    scope: { type: "string", enum: ["read"], description: "Somente leitura (read) nesta versão" },
    tool: {
      type: "string",
      description: "Opcional: nome de uma ferramenta de leitura do app (ex.: list_messages) quando houver mais de uma",
    },
  },
  additionalProperties: false,
} as const;

function connectorSummary(view: HomeWidgetView): string {
  const connector = view.spec.connector;
  if (!connector) return "";
  const app = connector.app || view.connectorState?.app || connector.id;
  const scope = connector.scope === "read_write" ? "ler e alterar" : "ler";
  const parts: string[] = [`Usa ${app} · ${scope}`];
  const state = view.connectorState;
  if (state?.status === "connected" && view.permission === "granted") {
    parts.push(`Conectado ao ${state.app} · ${state.scope === "read" ? "só leitura" : "ler e alterar"}`);
  } else if (state?.status === "disconnected") {
    parts.push("conector desconectado — reconecte o app em Conectores para atualizar");
  } else if (view.permissionRequired && view.permission !== "granted") {
    parts.push(
      `permissão ${view.permission} — avise a pessoa que ela precisa tocar em Permitir no cartão do widget antes da primeira leitura`,
    );
  }
  return parts.join(" · ");
}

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
  const tools = async (listCtx: ToolContext): Promise<ToolDefinition[]> => {
    let apps: HomeWidgetConnectedApp[] = [];
    try {
      const owner = await personOf(listCtx);
      if (owner && deps.connectors)
        apps = await deps.connectors.listConnectedApps({ orgId: listCtx.orgId, userId: owner });
    } catch {
      apps = [];
    }
    const guide = connectedAppsGuide(apps);
    const defs: ToolDefinition[] = [
      {
        name: "list_home_widgets",
        description:
          "List the Douggy Widgets (home screen widgets) the person behind this run owns in this workspace, with revision, status, permission, connector and schedule. Read only. " +
          guide,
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
                `- ${w.title} (id ${w.id}, ${w.spec.kind ?? "local"}, v${w.specRev}, ${w.status}, permissão ${w.permission}, rotina ${w.schedule}${w.spec.connector ? `, usa ${w.spec.connector.app ?? w.spec.connector.id} · ${w.spec.connector.scope === "read_write" ? "ler e alterar" : "ler"}${w.connectorState?.status === "disconnected" ? " (conector desconectado)" : ""}` : ""})`,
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
          "Create a private Douggy Widget for the person behind this run from a built-in template (placar, reuniao, agua, pedidos, mercado, contagem, habitos) or an explicit HomeWidgetSpec v1. On a one-shot request without layout details, pass only template (and title): the template is the modern default with more icons, short labels and details on demand. When the person explicitly asks for a specific layout, full product names, a detailed list, exact rows or custom text, honor their request with an explicit spec (template omitted or custom) or density detailed; their words win over the default. Visual freedom lives in safe, offline spec fields: skin (paper, ink, agent, ok, warn, danger, glass, neon, sunset), accent (lime, blue, green, teal, amber, violet, pink, orange, red, ink, paper), visual ({ surface: glass|solid|outline, radius: soft|round|sharp, pattern: none|glow|dots|grid|stripes, align: left|center|right }), animation ({ preset: none|pulse|glow|shimmer|slide|bounce|border|count, speed: slow|normal|fast }) and icon (closed list HOME_WIDGET_ICONS such as trophy, calendar, counter, table, checkbox, clock, drop, cart, package, wallet, heart, star, bolt, fire, target, coffee, gift, book, chart, music, leaf, plane). Animation presets are built-in CSS/JS motions (pulse = pulsar, glow = brilhar, shimmer = varredura de luz, slide = deslizar, bounce = quicar, border = borda animada/arco-íris, count = contar subindo) and automatically respect prefers-reduced-motion; specs never accept arbitrary HTML, CSS, scripts or network resources. When they ask for a common color, set both skin and the matching accent (azul: agent/blue, verde: ok/green, vermelho: danger/red, laranja: warn/orange, amarelo: warn/amber, claro: paper, escuro: ink). Validates the spec, enforces the 5-widget limit and records version 1. Limit 5 per person; no sharing. To create a widget with a connected app (plugin/conector: Gmail, Google Drive, WhatsApp, custom MCP...), pass connector: { id: '<id do app conectado>', scope: 'read' } (1 app por widget, somente leitura); the tool resolves the real connection, seals the app name and scope in the spec and leaves permission pending until the person taps Permitir. " +
          guide,
        scope: "",
        inputSchema: {
          type: "object",
          properties: {
            template: {
              type: "string",
              enum: ["placar", "reuniao", "agua", "pedidos", "mercado", "contagem", "habitos"],
            },
            title: { type: "string" },
            icon: {
              type: "string",
              description:
                "Optional icon from HOME_WIDGET_ICONS (trophy, calendar, counter, table, checkbox, clock, drop, cart, heart, star, bolt, fire, target, coffee, gift, book, chart, music, leaf, plane...).",
            },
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
                "A HomeWidgetSpec v1; validated by the server. Supports skin, accent, icon, visual {surface,radius,pattern,align}, animation {preset,speed}, stateSchema, actions and blocks (text, number, list, badge, icon, button, counter, check, toggle, input, progress, divider, spacer, card/vstack/hstack). Use it for an explicit layout, density detailed, colors, styles or animation/effects.",
            },
            connector: connectorInputSchema,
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
                icon: typeof input.icon === "string" ? input.icon : undefined,
                density: input.density === "detailed" || input.density === "visual" ? input.density : undefined,
                spec: input.spec,
                connector:
                  input.connector && typeof input.connector === "object"
                    ? (input.connector as Record<string, unknown>)
                    : undefined,
                example: false,
                agentId: c.agentId,
                runId: c.runId,
                note: "Criado pelo agente",
              },
            );
            const conn = connectorSummary(view);
            return {
              content: `Widget "${view.title}" criado (id ${view.id}, v${view.specRev}${view.permissionRequired ? `, permissão ${view.permission}` : ""}).${conn ? ` ${conn}.` : ""}`,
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
          "Change a Douggy Widget's spec, title or prompt for the person behind this run. Use patch to change only the aspects the person asked for (layout blocks, icon, skin/accent color, visual style, animation preset, text) without resending or losing the rest of the spec; state and data are preserved. Visual fields: skin (paper, ink, agent, ok, warn, danger, glass, neon, sunset), accent (lime, blue, green, teal, amber, violet, pink, orange, red, ink, paper), icon (HOME_WIDGET_ICONS: trophy, calendar, counter, table, checkbox, clock, drop, cart, package, wallet, heart, star, bolt, fire, target, coffee, gift, book, chart, music, leaf, plane...), visual ({ surface: glass|solid|outline, radius: soft|round|sharp, pattern: none|glow|dots|grid|stripes, align: left|center|right }), animation ({ preset: none|pulse|glow|shimmer|slide|bounce|border|count, speed: slow|normal|fast }). Presets map to Portuguese requests: pulsar=pulse, brilhar=glow, shimmer=shimmer, deslizar=slide, quicar=bounce, borda animada/arco-íris=border, contar subindo=count. Animations are safe offline presets and respect prefers-reduced-motion; no arbitrary HTML, CSS, scripts or network resources are accepted. Keep the person's explicit layout/density request; otherwise keep the template's visual default. When they ask for a common color, set both skin and the matching accent (azul: agent/blue, verde: ok/green, vermelho: danger/red, laranja: warn/orange, amarelo: warn/amber, claro: paper, escuro: ink). Saving creates a new revision (history keeps 20). Widening the manifest (new connector, host, AI or write action) waits for the person's permission and keeps the previous revision active until they allow it; narrowing applies at once. To use or change a connected app (plugin/conector), pass connector: { id: '<id do app conectado>', scope: 'read' } (or patch.connector); only one app per widget, read-only in this version, and changing/widening asks permission again. " +
          guide,
        scope: "",
        inputSchema: {
          type: "object",
          properties: {
            widget_id: { type: "string" },
            title: { type: "string" },
            icon: {
              type: "string",
              description: "Optional new icon from HOME_WIDGET_ICONS for the widget (keeps the rest of the spec).",
            },
            prompt: { type: "string" },
            schedule: { type: "string", enum: ["quarter", "half", "hour", "day", "week", "manual"] },
            density: {
              type: "string",
              enum: ["visual", "detailed"],
              description:
                "Use detailed only when the person asked for full names or a detailed list; default is visual.",
            },
            note: { type: "string" },
            patch: {
              type: "object",
              description:
                "Partial HomeWidgetSpec v1 merged onto the current spec, preserving the rest of the layout and all state/data. Examples: { animation: { preset: 'pulse', speed: 'slow' } }, { accent: 'blue', skin: 'agent' }, { icon: 'trophy' }, { visual: { pattern: 'glow', radius: 'round' } }, { title: 'Novo nome' }, { blocks: [...] }. Use patch instead of spec when only some aspects change; do not send both.",
            },
            spec: {
              type: "object",
              description:
                "A full HomeWidgetSpec v1 replacing the current spec. Set density to detailed (or provide explicit blocks with template custom) when the person asked for full names or a detailed list. Prefer patch for partial changes so nothing else is lost.",
            },
            connector: connectorInputSchema,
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
            if (input.spec !== undefined && input.patch !== undefined) {
              return refusal("Use spec ou patch, não os dois: patch muda só o que foi pedido e preserva o resto.");
            }
            if (
              input.patch !== undefined &&
              (typeof input.patch !== "object" || input.patch === null || Array.isArray(input.patch))
            ) {
              return refusal("patch precisa ser um objeto com os campos do spec a mudar.");
            }
            const currentSpec = (current.spec ?? {}) as Record<string, unknown>;
            let nextSpec: unknown = input.spec ?? currentSpec;
            let connectorInput: unknown = input.connector;
            if (input.patch !== undefined) {
              const patch = input.patch as Record<string, unknown>;
              if (connectorInput === undefined && "connector" in patch) connectorInput = patch.connector;
              const merged: Record<string, unknown> = { ...currentSpec, ...patch };
              for (const key of ["visual", "animation"] as const) {
                const base = currentSpec[key];
                const incoming = patch[key];
                if (
                  base &&
                  incoming &&
                  typeof base === "object" &&
                  typeof incoming === "object" &&
                  !Array.isArray(base) &&
                  !Array.isArray(incoming)
                ) {
                  merged[key] = { ...(base as Record<string, unknown>), ...(incoming as Record<string, unknown>) };
                }
              }
              nextSpec = merged;
            }
            if (!isBackground) {
              const view = await updateHomeWidgetSpec({ ...deps, db: c.db }, userId, c.orgId, widgetId, {
                spec: nextSpec,
                density: input.density === "detailed" || input.density === "visual" ? input.density : undefined,
                title: typeof input.title === "string" ? input.title : undefined,
                icon: typeof input.icon === "string" ? input.icon : undefined,
                prompt: typeof input.prompt === "string" ? input.prompt : undefined,
                schedule: typeof input.schedule === "string" ? input.schedule : undefined,
                connector:
                  connectorInput && typeof connectorInput === "object"
                    ? (connectorInput as Record<string, unknown>)
                    : connectorInput === null
                      ? null
                      : undefined,
                note: typeof input.note === "string" ? input.note : "Mudado pelo agente",
              });
              const conn = connectorSummary(view);
              return {
                content: view.pending
                  ? `A mudança amplia permissões e está aguardando a pessoa permitir; a revisão v${view.specRev} continua ativa.${conn ? ` ${conn}.` : ""}`
                  : `Feito — widget "${view.title}" agora é a versão ${view.specRev}.${conn ? ` ${conn}.` : ""}`,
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
          "Refresh a Douggy Widget's data from its routine or question run: validated against dataSchema, snapshot <= 32 KiB. Never changes layout, visual style, animation/effects, icon, title or permissions and never posts to chat; to change those use change_home_widget (with patch or spec), where visual {surface,radius,pattern,align} and animation {preset: none|pulse|glow|shimmer|slide|bounce|border|count, speed} are accepted. Use failed for a failure reason. A widget with a connected app (plugin/conector) is refreshed by a short read-only run through that app; never writes or posts. " +
          guide,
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
  const sourceName = "home_widgets";
  return { name: sourceName, tools };
}
