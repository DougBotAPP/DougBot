import type { OpenAPIHono } from "@hono/zod-openapi";

/** Routes are fixed before the listener starts. Only the document bytes belong to the registry.
 * Authentication, request IDs and response headers still run for each request. */
export function registerOpenApi(api: OpenAPIHono, config: Parameters<OpenAPIHono["getOpenAPI31Document"]>[0]) {
  let document: Blob | undefined;
  api.get("/openapi.json", (c) => {
    try {
      document ??= new Blob([JSON.stringify(api.getOpenAPI31Document(config))]);
      return c.body(document, 200, { "content-type": "application/json" });
    } catch (error) {
      return c.json(error, 500);
    }
  });
}
