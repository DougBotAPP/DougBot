import { expect, test } from "bun:test";
import { testConfig } from "@dougbot/config";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { issueParams } from "../src/http/errors";
import {
  type AppDeps,
  described,
  errors,
  isUuid,
  json,
  noContent,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "../src/routes/app/context";
import { notificationRoutes } from "../src/routes/app/notifications";
import { vaultRoutes } from "../src/routes/app/vault";

test("shared route fields accept the same values and report the same nested issues as fresh schemas", () => {
  const values = [
    null,
    undefined,
    {},
    [],
    true,
    false,
    "true",
    "",
    "🦜",
    "1",
    crypto.randomUUID(),
    -1,
    0,
    0.1,
    1,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  const schemas = {
    uuid: z.uuid(),
    text: z.string(),
    boolean: z.boolean(),
    number: z.number(),
    integer: z.number().int(),
  };
  const expected = new Map<string, z.ZodType>();
  for (const [name, schema] of Object.entries(schemas)) {
    const suffix = name.charAt(0).toUpperCase() + name.slice(1);
    expected.set(name, schema);
    expected.set(`optional${suffix}`, schema.optional());
    expected.set(`nullable${suffix}`, schema.nullable());
  }
  expect(Object.keys(scalar).sort()).toEqual([...expected.keys()].sort());
  const model = (schema: z.ZodType) => z.object({ items: z.array(z.object({ value: schema })) });
  for (const [name, field] of Object.entries(scalar)) {
    const fresh = expected.get(name);
    if (!fresh) throw new Error(name);
    const before = model(fresh),
      after = model(field);
    for (const value of values) {
      const data = { items: [{ value }] };
      const read = (schema: z.ZodType) => {
        const result = schema.safeParse(data);
        return result.success ? result.data : result.error.issues;
      };
      expect(read(after), name).toEqual(read(before));
    }
    const request = objectBody({ field });
    expect(request.required).toBe(true);
    expect(request.content["application/json"].schema.shape.field).toBe(field);
    for (const description of [undefined, "", "Created", "OK", "Atualizado"]) {
      expect(returns.ok(field, description)).toEqual({ 200: json(field, description), ...errors });
      expect(returns.created(field, description)).toEqual({ 201: json(field, description ?? "Created"), ...errors });
      const obj = returns.object({ field }, description);
      expect(obj[200].content["application/json"].schema.shape.field).toBe(field);
      expect(obj[200].description).toBe(description ?? "OK");
    }
  }
  expect(returns.done).toEqual({ ...noContent, ...errors });
});

test("ebd761611f: only text and collections have length errors, even inside a list of objects", () => {
  for (const n of [1, 2, 10, 60, 100]) {
    const verify = (
      schema: z.ZodType,
      value: unknown,
      expected: { issue: string } | { issue: string; max: number },
    ) => {
      const parsed = objectBody({ items: z.array(z.object({ value: schema })) }).content[
        "application/json"
      ].schema.safeParse({ items: [{ value }] });
      if (parsed.success) throw new Error("expected an out-of-range value");
      expect(issueParams(parsed.error.issues[0])).toEqual({ field: "items.0.value", ...expected });
    };
    for (const schema of [scalar.integer, scalar.number]) {
      verify(schema.max(n), n + 1, { issue: "invalid" });
      verify(schema.min(n), n - 1, { issue: "invalid" });
    }
    verify(scalar.text.max(n), "x".repeat(n + 1), { issue: "too_long", max: n });
    verify(z.array(scalar.number).max(n), Array(n + 1).fill(1), { issue: "too_many", max: n });
    verify(z.set(scalar.number).max(n), new Set(Array.from({ length: n + 1 }, (_, i) => i)), {
      issue: "too_many",
      max: n,
    });
    for (const [schema, value] of [
      [scalar.text, ""],
      [z.array(scalar.text), []],
    ] as const)
      verify(schema.min(n), value, { issue: n === 1 ? "missing" : "invalid" });
  }
});

test("every described scalar keeps its own description and accepts precisely the base field's values", () => {
  const app = new OpenAPIHono();
  const fields: Record<string, z.ZodType> = {};
  for (const key of Object.keys(scalar) as (keyof typeof scalar)[]) {
    fields[key] = scalar[key];
    for (const name of ["first", "second"]) {
      const label = `${key}-${name}`;
      const field = described[key](label);
      fields[label] = field;
      for (const value of [undefined, null, true, false, "", 1, 1.5, NaN, crypto.randomUUID(), {}, []]) {
        const read = (s: z.ZodType) => {
          const r = s.safeParse(value);
          return r.success ? r.data : r.error.issues;
        };
        expect(read(field)).toEqual(read(scalar[key]));
      }
    }
  }
  app.openapi(
    createRoute({ method: "get", path: "/fields", responses: { 200: json(z.object(fields).openapi("Fields")) } }),
    (c) => c.json({}, 200),
  );
  const doc = app.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "test", version: "1" } });
  const schema = doc.components?.schemas?.Fields;
  if (!schema || !("properties" in schema)) throw new Error("Missing fields");
  for (const key of Object.keys(fields))
    expect(schema.properties?.[key]?.description).toBe(key.includes("-") ? key : undefined);
});

test("UUID filters agree with the route schema at every position, including special values", () => {
  const inputs: unknown[] = [
    null,
    undefined,
    123,
    {},
    [],
    true,
    "",
    "not-an-id",
    ["00000000-0000-0000-0000-000000000000"],
  ];
  for (const id of [
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
    crypto.randomUUID(),
  ]) {
    inputs.push(id, id.toUpperCase(), `${id}\n`, `${id} `, id.slice(1));
    for (let i = 0; i < id.length; i++)
      for (const c of "0123456789abcdefABCDEF-_g") inputs.push(id.slice(0, i) + c + id.slice(i + 1));
  }
  for (const v of inputs) expect(isUuid(v)).toBe(scalar.uuid.safeParse(v).success);
});

test("8fee1a2c0c, 2008ac1113, c9401d18c1, 09bea6baf5: notification responses retain reason, origin, cloud, widget detail and routine creator", () => {
  const app = notificationRoutes({ config: testConfig(), adapters: {} } as AppDeps);
  const routes = app.openAPIRegistry.definitions.filter(
    (d) => d.type === "route" && /notifications\/\{notificationId\}\/(read|done)$/.test(d.route.path),
  );
  expect(routes).toHaveLength(2);
  for (const d of routes) {
    if (d.type !== "route") throw new Error("not a route");
    const response = d.route.responses[200];
    if (!response || !("content" in response)) throw new Error("Missing response");
    const media = response.content?.["application/json"];
    const schema = media && "schema" in media ? media.schema : undefined;
    if (!(schema instanceof z.ZodType)) throw new Error("Missing schema");
    for (const text of ["", "café", "作業", "off"]) {
      const base = {
        id: crypto.randomUUID(),
        waiting: true,
        actors: [],
        count: 1,
        source: {},
        readAt: null,
        doneAt: null,
        snoozedUntil: null,
        createdAt: "now",
        updatedAt: "now",
      };
      for (const variant of [
        { kind: "routine_paused", latest: { reason: text } },
        { kind: "routine_failed", latest: { reason: text } },
        { kind: "approval", latest: { origin: { kind: "unattended" } } },
        { kind: "approval", latest: { origin: { kind: "routine", routineId: text, routineName: text } } },
        { kind: "org_standing", latest: { cloud: !!text, text } },
        { kind: "widget_failed", latest: { reason: "missing_credential", detail: text } },
        { kind: "agent_unreached", latest: {}, source: { userId: text } },
      ]) {
        const row = { ...base, ...variant };
        expect(schema.parse(row)).toEqual(row);
      }
    }
  }
});

test("c425b558d9: create and edit let the engine name vault items when the trimmed title is empty", () => {
  const app = vaultRoutes({ config: testConfig() } as AppDeps);
  const tested = [];
  for (const d of app.openAPIRegistry.definitions) {
    if (d.type !== "route") continue;
    const { method, path, request } = d.route;
    if (
      method === "post" ? !path.endsWith("/vault/items") : method !== "patch" || !path.endsWith("/vault/items/{itemId}")
    )
      continue;
    const media = request?.body?.content["application/json"];
    const schema = media && "schema" in media ? media.schema : undefined;
    if (!(schema instanceof z.ZodType)) throw new Error(path);
    tested.push(method);
    for (const kind of ["login", "key", "contact"]) {
      for (const scope of ["personal", "team"]) {
        const input = method === "post" ? { kind, scope } : {};
        expect(schema.safeParse(input).success).toBe(method === "patch");
        for (const title of ["", " ", "\t\n", "\u00a0", " café ", "x".repeat(120), "x".repeat(121)]) {
          const result = schema.safeParse({ ...input, title });
          expect(result.success).toBe(title.trim().length <= 120);
          if (result.success) expect(result.data).toEqual({ ...input, title: title.trim() });
        }
      }
    }
  }
  expect(tested.sort()).toEqual(["patch", "post"]);
});

test("workspace handlers receive validated path values and the session actor independently of the payload", async () => {
  const config = testConfig();
  const auth = {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get("test-user");
        return id ? { user: { id } } : null;
      },
    },
  };
  const { app, workspace } = organizationRoutes({ config, auth } as unknown as AppDeps, ["test"]);
  const responses = returns.done;
  let calls = 0;
  workspace.get("/self", { responses }, (c, { orgId }, actor) =>
    c.body(null, 204, { "test-result": `${orgId}/${actor}` }),
  );
  for (const register of [workspace.post, workspace.patch, workspace.put, workspace.delete]) {
    register(
      "/items/{id}",
      {
        params: OrgParams.extend({ id: z.coerce.number().int().positive() }),
        query: z.object({ limit: z.coerce.number().int().positive() }),
        body: objectBody({ userId: scalar.text }),
        responses,
      },
      (c, params, actor) => {
        calls++;
        expect(params).toBe(c.req.valid("param"));
        const id: number = params.id;
        const limit: number = c.req.valid("query").limit;
        return c.body(null, 204, {
          "test-result": [params.orgId, id, limit, actor, c.req.valid("json").userId].join("/"),
        });
      },
    );
  }
  for (const org of [crypto.randomUUID(), "00000000-0000-0000-0000-000000000000", "bad"]) {
    for (const actor of ["", "alice", "bob"]) {
      const headers = { origin: config.PUBLIC_URL, "content-type": "application/json", "test-user": actor };
      const root = `/organizations/${org}`;
      const res = await app.request(`${root}/self`, { headers });
      expect(res.status).toBe(!actor ? 401 : org === "bad" ? 400 : 204);
      if (res.ok) expect(res.headers.get("test-result")).toBe(`${org}/${actor}`);
      for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
        for (const [id, limit, userId] of [
          ["07", "02", "other"],
          ["0", "1", "other"],
          ["8", "-1", "other"],
          ["8", "1", null],
        ] as const) {
          const before = calls;
          const response = await app.request(`${root}/items/${id}?limit=${limit}`, {
            method,
            headers,
            body: JSON.stringify({ userId }),
          });
          const valid = org !== "bad" && +id > 0 && +limit > 0 && userId !== null;
          expect(response.status).toBe(!actor ? 401 : valid ? 204 : 400);
          expect(calls - before).toBe(Number(!!actor && valid));
          if (response.ok)
            expect(response.headers.get("test-result")).toBe([org, +id, +limit, actor, userId].join("/"));
        }
      }
    }
  }
});

function checkWorkspaceTypes({ workspace }: ReturnType<typeof organizationRoutes>) {
  const responses = returns.done;
  // @ts-expect-error The schema must include every placeholder in the suffix.
  workspace.get("/items/{id}", { params: OrgParams, responses }, (c) => c.body(null, 204));
  // @ts-expect-error Additional path fields cannot replace the workspace ID.
  workspace.get("/items/{id}", { params: z.object({ id: scalar.uuid }), responses }, (c) => c.body(null, 204));
  // @ts-expect-error A nested request would silently bypass the flat schema fields.
  workspace.get("/items", { request: { params: OrgParams }, responses }, (c) => c.body(null, 204));
}
void checkWorkspaceTypes;
