import { createHash } from "node:crypto";
import {
  askHomeWidgetForUser,
  createHomeWidget,
  createHomeWidgetInstallation,
  deleteHomeWidget,
  getHomeWidget,
  getHomeWidgetSnapshotForUser,
  getPublicWidgetState,
  type HomeWidgetDeps,
  listHomeWidgets,
  refreshHomeWidgetData,
  removeHomeWidgetInstallation,
  rotateHomeWidgetInstallationToken,
  runHomeWidgetActionForUser,
  setHomeWidgetInstallationPaused,
  setHomeWidgetPermission,
  setHomeWidgetRoutinePaused,
  syncHomeWidgetStateForUser,
  updateHomeWidgetSpec,
} from "@dougbot/engine";
import { HOME_WIDGET_TEMPLATES } from "@dougbot/ui/home-widgets";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiError, domainErrorResponse } from "../../http/errors";
import { pickEncoding } from "../../http/static-assets";
import type { AppDeps } from "./context";
import { createAppRouter, requireSession } from "./context";

const tags = ["HomeWidgets"];
const STATIC_JSON_ENCODINGS = ["zstd", "gzip"] as const;
const HOME_WIDGET_TEMPLATES_BYTES = Buffer.from(
  JSON.stringify({
    templates: HOME_WIDGET_TEMPLATES.map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      icon: t.icon,
      example: t.example,
      spec: t.spec,
      initialData: t.initialData,
    })),
  }),
);
const HOME_WIDGET_TEMPLATES_ETAG = `W/"${createHash("sha256").update(HOME_WIDGET_TEMPLATES_BYTES).digest("hex").slice(0, 16)}"`;
const HOME_WIDGET_TEMPLATES_GZIP = Bun.gzipSync(HOME_WIDGET_TEMPLATES_BYTES);
const HOME_WIDGET_TEMPLATES_ZSTD = Bun.zstdCompressSync(HOME_WIDGET_TEMPLATES_BYTES);

function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const norm = (value: string) => value.trim().replace(/^W\//i, "");
  const target = norm(etag);
  return header.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === "*" || norm(candidate) === target;
  });
}

function off(c: Context) {
  return apiError(c, 404, "home_widgets.off", "Douggy Widgets are disabled on this server");
}

function widgetDeps(deps: AppDeps): HomeWidgetDeps {
  return {
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    log: (event) => deps.log?.info("home widget", { ...event }),
  };
}

async function bodyOf(c: Context): Promise<Record<string, unknown>> {
  try {
    const value = (await c.req.json()) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value as Record<string, unknown>;
  } catch {
    throw Object.assign(new Error("Send a valid JSON object"), { code: "home_widget.invalid_request" });
  }
}

/** Maps domain errors; invalid specs/state are 422 with the failing field. */
function mapError(c: Context, error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "Request failed";
  const params = (error as { params?: Record<string, unknown> } | null)?.params;
  if (code === "home_widget.invalid_request") return apiError(c, 400, code, message, params);
  if (code === "home_widget.invalid_spec" || code === "home_widget.invalid_state" || code === "home_widget.too_large") {
    if (code === "home_widget.too_large") return apiError(c, 413, code, message, params);
    return apiError(c, 422, code, message, params);
  }
  if (code === "home_widget.invalid_schedule") return apiError(c, 422, code, message, params);
  const mapped = domainErrorResponse(error, c);
  if (mapped) return mapped;
  throw error;
}

async function run(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    return mapError(c, error);
  }
}

export function homeWidgetRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const auth = requireSession(deps.auth);
  app.use("/organizations/*", auth);
  const wd = () => widgetDeps(deps);
  const orgIdOf = (c: Context) => c.req.param("orgId") ?? "";
  const widgetIdOf = (c: Context) => c.req.param("widgetId") ?? "";
  const userIdOf = (c: Context) => c.get("user").id;

  app.get("/organizations/:orgId/home-widgets/templates", (c) => {
    if (!deps.config.HOME_WIDGETS) return off(c);
    const baseHeaders = {
      etag: HOME_WIDGET_TEMPLATES_ETAG,
      "cache-control": "private, max-age=3600",
      vary: "Accept-Encoding",
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), HOME_WIDGET_TEMPLATES_ETAG)) {
      return c.body(null, 304, baseHeaders);
    }
    const encoding = pickEncoding(c.req.header("accept-encoding"), STATIC_JSON_ENCODINGS);
    if (encoding === "zstd") {
      return new Response(HOME_WIDGET_TEMPLATES_ZSTD, {
        status: 200,
        headers: {
          ...baseHeaders,
          "content-type": "application/json; charset=UTF-8",
          "content-encoding": "zstd",
          "content-length": String(HOME_WIDGET_TEMPLATES_ZSTD.byteLength),
        },
      });
    }
    if (encoding === "gzip") {
      return new Response(HOME_WIDGET_TEMPLATES_GZIP, {
        status: 200,
        headers: {
          ...baseHeaders,
          "content-type": "application/json; charset=UTF-8",
          "content-encoding": "gzip",
          "content-length": String(HOME_WIDGET_TEMPLATES_GZIP.byteLength),
        },
      });
    }
    return new Response(HOME_WIDGET_TEMPLATES_BYTES, {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-type": "application/json; charset=UTF-8",
        "content-length": String(HOME_WIDGET_TEMPLATES_BYTES.byteLength),
      },
    });
  });

  app.get("/organizations/:orgId/home-widgets/export", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const widgets = await listHomeWidgets(wd(), userIdOf(c), orgIdOf(c));
      return c.json({ exportedAt: new Date().toISOString(), widgets });
    }),
  );

  app.get("/organizations/:orgId/home-widgets", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const widgets = await listHomeWidgets(wd(), userIdOf(c), orgIdOf(c));
      return c.json({ widgets });
    }),
  );

  app.post("/organizations/:orgId/home-widgets", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const widget = await createHomeWidget(wd(), userIdOf(c), orgIdOf(c), {
        template: typeof body.template === "string" ? body.template : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        icon: typeof body.icon === "string" ? body.icon : undefined,
        spec: body.spec,
        prompt: typeof body.prompt === "string" ? body.prompt : undefined,
        schedule: typeof body.schedule === "string" ? body.schedule : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
        platform: typeof body.platform === "string" ? (body.platform as "ios" | "android" | "web") : undefined,
      });
      return c.json({ widget }, 201);
    }),
  );

  app.get("/organizations/:orgId/home-widgets/:widgetId", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const widget = await getHomeWidget(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c));
      return c.json({ widget });
    }),
  );

  app.get("/organizations/:orgId/home-widgets/:widgetId/snapshot", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const { snapshot, etag } = await getHomeWidgetSnapshotForUser(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c));
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304, { ETag: etag, "Cache-Control": "private, no-store" });
      }
      return c.json(snapshot, 200, { ETag: etag, "Cache-Control": "private, no-store" });
    }),
  );

  app.put("/organizations/:orgId/home-widgets/:widgetId/spec", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const widget = await updateHomeWidgetSpec(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c), {
        spec: body.spec,
        prompt: typeof body.prompt === "string" ? body.prompt : undefined,
        schedule: typeof body.schedule === "string" ? body.schedule : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        icon: typeof body.icon === "string" ? body.icon : undefined,
      });
      return c.json({ widget });
    }),
  );

  app.delete("/organizations/:orgId/home-widgets/:widgetId", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const result = await deleteHomeWidget(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c));
      return c.json(result);
    }),
  );

  app.get("/organizations/:orgId/home-widgets/:widgetId/state", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      return c.json(await getPublicWidgetState(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c)));
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/state", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const result = await syncHomeWidgetStateForUser(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c), body.ops);
      return c.json(result);
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/permission", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const action = body.action;
      if (action !== "grant" && action !== "refuse" && action !== "revoke") {
        return apiError(c, 400, "invalid_request", "action must be grant, refuse or revoke");
      }
      const widget = await setHomeWidgetPermission(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c), action);
      return c.json({ widget });
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/ask", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const result = await askHomeWidgetForUser(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c), body.question);
      return c.json(result);
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/actions/:actionKey", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const result = await runHomeWidgetActionForUser(
        wd(),
        userIdOf(c),
        orgIdOf(c),
        widgetIdOf(c),
        c.req.param("actionKey") ?? "",
        {
          confirm: body.confirm === true,
          ops: body.ops,
        },
      );
      return c.json(result);
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/installs", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const result = await createHomeWidgetInstallation(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c), {
        deviceId: String(body.deviceId ?? ""),
        platform: typeof body.platform === "string" ? body.platform : undefined,
        appVersion: typeof body.appVersion === "string" ? body.appVersion : undefined,
        osVersion: typeof body.osVersion === "string" ? body.osVersion : undefined,
        sizePref: typeof body.sizePref === "string" ? body.sizePref : undefined,
        themePref: typeof body.themePref === "string" ? body.themePref : undefined,
      });
      return c.json(result, 201);
    }),
  );

  app.delete("/organizations/:orgId/home-widgets/:widgetId/installs/:installId", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const result = await removeHomeWidgetInstallation(
        wd(),
        userIdOf(c),
        orgIdOf(c),
        widgetIdOf(c),
        c.req.param("installId") ?? "",
      );
      return c.json(result);
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/installs/:installId/pause", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      if (typeof body.paused !== "boolean") {
        return apiError(c, 400, "invalid_request", "paused must be a boolean");
      }
      const result = await setHomeWidgetInstallationPaused(
        wd(),
        userIdOf(c),
        orgIdOf(c),
        widgetIdOf(c),
        c.req.param("installId") ?? "",
        body.paused,
      );
      return c.json(result);
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/installs/:installId/rotate", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const result = await rotateHomeWidgetInstallationToken(
        wd(),
        userIdOf(c),
        orgIdOf(c),
        widgetIdOf(c),
        c.req.param("installId") ?? "",
      );
      return c.json(result);
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/routine", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      const body = await bodyOf(c);
      const action = body.action;
      if (action !== "pause" && action !== "resume") {
        return apiError(c, 400, "invalid_request", "action must be pause or resume");
      }
      const widget = await setHomeWidgetRoutinePaused(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c), action);
      return c.json({ widget });
    }),
  );

  app.post("/organizations/:orgId/home-widgets/:widgetId/refresh", (c) =>
    run(c, async () => {
      if (!deps.config.HOME_WIDGETS) return off(c);
      await getHomeWidget(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c));
      const result = await refreshHomeWidgetData(wd(), orgIdOf(c), widgetIdOf(c), { manual: true });
      return c.json({ widget: await getHomeWidget(wd(), userIdOf(c), orgIdOf(c), widgetIdOf(c)), result });
    }),
  );

  // Keep OpenAPIHono happy even when the doc generator walks this router alone.
  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/home-widgets/_meta",
      tags,
      summary: "Douggy Widgets capability metadata",
      request: { params: z.object({ orgId: z.string() }) },
      responses: {
        200: { description: "OK", content: { "application/json": { schema: z.object({ enabled: z.boolean() }) } } },
      },
    }),
    (c) => c.json({ enabled: deps.config.HOME_WIDGETS }, 200),
  );

  return app;
}
