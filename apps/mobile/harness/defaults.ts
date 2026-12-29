/**
 * The screen harness's empty answers (harness/README.md): every route `@dougbot/client` calls, read from its own code
 * (packages/client/src/api/http-client.ts), with an answer of the right shape and nothing in it: a list for a list, a
 * zero for a count, an object with its lists empty. The fixtures (`fixtures.ts`) fill the routes the screens being
 * looked at read; everything else draws as an empty workspace would, never as an error.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { emptyValue, fillValue, readShapes } from "./shapes";

export interface DefaultRoute {
  method: string;
  pattern: RegExp;
  /** The client's path template, for the log. */
  template: string;
  /** The answer's type as the client writes it (`{ agents: Agent[] }`). */
  type: string;
  body: unknown;
}

/** A path template (`${org(orgId)}/agents/${enc(id)}`) as a regular expression over the request's path. */
function patternOf(template: string): RegExp {
  let re = "";
  let i = 0;
  while (i < template.length) {
    if (template.startsWith("${", i)) {
      let depth = 0;
      let j = i;
      for (; j < template.length; j++) {
        if (template[j] === "{") depth++;
        if (template[j] === "}") {
          depth--;
          if (depth === 0) break;
        }
      }
      const expr = template.slice(i + 2, j);
      if (expr.startsWith("org(")) re += "/api/app/organizations/[^/]+";
      else if (expr.startsWith("enc(") || /^[a-z]\w*$/i.test(expr)) re += "[^/?]+";
      else re += "[^?]*";
      i = j + 1;
    } else {
      re += template[i]?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") ?? "";
      i++;
    }
  }
  return new RegExp(`^${re}$`);
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Scans the client for `request<T>(path, options)` and keeps one empty answer per route. */
/** Every `.ts` file of the client's sources (its types live in several). */
function sources(dir: string, skip?: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(path, skip));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && path !== skip) out.push(path);
  }
  return out;
}

export function readDefaults(repoRoot: string): {
  routes: DefaultRoute[];
  fill: (type: string, value: unknown) => unknown;
} {
  const clientSrc = join(repoRoot, "packages/client/src");
  const typesFile = join(clientSrc, "api/types.ts");
  const shapes = readShapes([typesFile, ...sources(clientSrc, typesFile)]);
  const emptyOf = (type: string) => emptyValue(shapes, type);
  // The client's routes: its main file and each area's own (`dashboards/api.ts`, `kanban/api.ts`, `live/api.ts`).
  const files = [join(clientSrc, "api/http-client.ts")];
  for (const entry of readdirSync(clientSrc, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(clientSrc, entry.name, "api.ts");
    if (existsSync(file)) files.push(file);
  }
  const routes: DefaultRoute[] = [];
  const byKey = new Map<string, DefaultRoute>();
  for (const file of files) readRoutes(readFileSync(file, "utf8"), routes, byKey, emptyOf);
  return { routes, fill: (t, value) => fillValue(shapes, t, value) };
}

/** Method-bucketed matcher with a bounded path cache so repeated harness requests skip linear regex scans. */
export function createRouteMatcher(
  routes: DefaultRoute[],
  maxCache = 512,
): (method: string, path: string) => DefaultRoute | null {
  const byMethod = new Map<string, DefaultRoute[]>();
  for (const route of routes) {
    let bucket = byMethod.get(route.method);
    if (!bucket) {
      bucket = [];
      byMethod.set(route.method, bucket);
    }
    bucket.push(route);
  }
  const cache = new Map<string, DefaultRoute | null>();
  return (method: string, path: string) => {
    const key = `${method}\0${path}`;
    if (cache.has(key)) return cache.get(key) ?? null;
    const bucket = byMethod.get(method);
    let hit: DefaultRoute | null = null;
    if (bucket) {
      for (const route of bucket) {
        if (route.pattern.test(path)) {
          hit = route;
          break;
        }
      }
    }
    if (cache.size >= maxCache) cache.clear();
    cache.set(key, hit);
    return hit;
  };
}

/** The `request<T>(path)` calls of one client file, as routes with an empty answer of their type. */
function readRoutes(
  src: string,
  routes: DefaultRoute[],
  byKey: Map<string, DefaultRoute>,
  emptyOf: (type: string) => unknown,
) {
  const re = /request<((?:(?!>\()[\s\S])*?)>\(\s*([`"])([\s\S]*?)\2/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const [, rawType = "", , template = ""] = m;
    // Nested generics: the regexp stops at the first `>(`; good enough for the types this client writes.
    const type = rawType.replace(/\s+/g, " ");
    const after = src.slice(re.lastIndex, re.lastIndex + 240);
    const close = after.indexOf(")),") >= 0 ? after : after;
    const methodMatch = close.match(/^[^)]*?method:\s*"(GET|POST|PUT|PATCH|DELETE)"/);
    const writes = /^\s*,\s*\{[^)]*?\b(json|form|body)\b/.test(close);
    const method = methodMatch?.[1] ?? (writes ? "POST" : "GET");
    const body = emptyOf(type === "void" ? "null" : type);
    // One route read by several methods: the answer with the most in it (a wrapper's lists over a bare `{}`).
    const key = `${method}\0${template}`;
    const twin = byKey.get(key);
    if (twin) {
      if (isObject(twin.body) && isObject(body)) twin.body = { ...body, ...twin.body };
      else if (twin.body === null || (isObject(twin.body) && Object.keys(twin.body).length === 0)) twin.body = body;
      continue;
    }
    const route: DefaultRoute = { method, pattern: patternOf(template), template, type, body };
    byKey.set(key, route);
    routes.push(route);
  }
}
