import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Plugin, parseSync, transformWithOxc } from "vite";
import {
  isSplitLocale,
  LOCALE_PACKS,
  type LocalePack,
  localePackVirtualId,
  packForNamespace,
  SPLIT_LOCALE_CODES,
  type SplitLocaleCode,
} from "./src/i18n/locale-pack-map";

const PACK_PREFIX = "virtual:doug-locale-pack/";
const RESOLVED_PACK_PREFIX = "\0doug-locale-pack/";
const RESOLVED_JSON_PREFIX = "\0doug-locale-json/";
const PACK_ID_RE = /^locale-(en|pt-BR)-(chat|agents|workspace|admin|public)\.js$/;
const JSON_ID_RE = /^([\w-]+)\.js$/;
const SECONDARY_LOCALE_JSON_RE = /\/packages\/i18n\/src\/locales\/([\w-]+)\.json$/;
const BOOT_LOCALE_TS_RE = /\/packages\/i18n\/src\/(en|pt-BR)-boot\.ts$/;
const REST_LOCALE_TS_RE = /\/packages\/i18n\/src\/(en|pt-BR)-rest\.ts$/;
const LOCALE_PACKS_RUNTIME_RE = /\/apps\/web\/src\/i18n\/locale-packs\.ts$/;
const PACK_IMPORTERS_MARKER = "/* __DOUG_LOCALE_PACK_IMPORTERS__ */ null";

type AstNode = { type: string; [key: string]: unknown };

/**
 * Encodes a pure JSON-serializable value as a single-quoted `JSON.parse('...')` expression.
 *
 * Using single quotes avoids escaping every `"` in the JSON payload (~55 KB raw saved per 1 MB locale) while letting
 * V8/JSC parse the dictionary on the native JSON fast-path instead of compiling a giant JS object-literal AST.
 */
export function jsonParseExpression(value: unknown): string {
  const json = JSON.stringify(value);
  const escaped = json
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "\\'")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `JSON.parse('${escaped}')`;
}

function resolveLocalTs(fromDir: string, specifier: string): string {
  const base = resolve(fromDir, specifier);
  for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`vite-json-locales: cannot resolve ${specifier} from ${fromDir}`);
}

function propertyKeyName(node: AstNode): string {
  if (node.type === "Identifier") return String(node.name);
  if (node.type === "Literal") return String(node.value);
  throw new Error(`vite-json-locales: unsupported object key node "${node.type}"`);
}

function evalAstExpr(node: AstNode, scope: ReadonlyMap<string, unknown>): unknown {
  switch (node.type) {
    case "Literal":
      return node.value;
    case "Identifier": {
      const name = String(node.name);
      if (name === "undefined") return undefined;
      if (!scope.has(name)) throw new Error(`vite-json-locales: unknown identifier "${name}"`);
      return scope.get(name);
    }
    case "TemplateLiteral": {
      const quasis = node.quasis as readonly AstNode[];
      const expressions = node.expressions as readonly AstNode[];
      let out = "";
      for (let i = 0; i < quasis.length; i++) {
        const val = quasis[i]?.value as { cooked?: string | null; raw?: string } | undefined;
        out += val?.cooked ?? val?.raw ?? "";
        if (i < expressions.length) {
          out += String(evalAstExpr(expressions[i] as AstNode, scope));
        }
      }
      return out;
    }
    case "UnaryExpression": {
      const arg = evalAstExpr(node.argument as AstNode, scope);
      if (node.operator === "-") return -(arg as number);
      if (node.operator === "+") return Number(arg);
      if (node.operator === "!") return !arg;
      throw new Error(`vite-json-locales: unsupported unary operator "${String(node.operator)}"`);
    }
    case "BinaryExpression": {
      if (node.operator === "+") {
        const left = evalAstExpr(node.left as AstNode, scope);
        const right = evalAstExpr(node.right as AstNode, scope);
        if (typeof left === "number" && typeof right === "number") return left + right;
        return `${String(left)}${String(right)}`;
      }
      throw new Error(`vite-json-locales: unsupported binary operator "${String(node.operator)}"`);
    }
    case "ArrayExpression": {
      const elements = node.elements as readonly (AstNode | null)[];
      return elements.map((el) => (el ? evalAstExpr(el, scope) : null));
    }
    case "ObjectExpression": {
      const out: Record<string, unknown> = {};
      const properties = node.properties as readonly AstNode[];
      for (const prop of properties) {
        if (prop.type === "SpreadElement") {
          const spread = evalAstExpr(prop.argument as AstNode, scope);
          if (spread && typeof spread === "object") Object.assign(out, spread);
          continue;
        }
        if (prop.type !== "Property") {
          throw new Error(`vite-json-locales: unsupported object property node "${prop.type}"`);
        }
        const keyNode = prop.key as AstNode;
        const key = prop.computed ? String(evalAstExpr(keyNode, scope)) : propertyKeyName(keyNode);
        out[key] = evalAstExpr(prop.value as AstNode, scope);
      }
      return out;
    }
    case "MemberExpression": {
      const obj = evalAstExpr(node.object as AstNode, scope) as Record<string, unknown>;
      const propNode = node.property as AstNode;
      const key = node.computed ? String(evalAstExpr(propNode, scope)) : propertyKeyName(propNode);
      return obj[key];
    }
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
      return evalAstExpr(node.expression as AstNode, scope);
    default:
      throw new Error(`vite-json-locales: unsupported expression node "${node.type}"`);
  }
}

/**
 * Evaluates a pure-data TypeScript locale module (and its local sibling data imports) via OXC AST without `eval`.
 */
export async function evalPureLocaleModule(
  filePath: string,
  cache: Map<string, Record<string, unknown>> = new Map(),
): Promise<Record<string, unknown>> {
  const absPath = resolve(filePath);
  const cached = cache.get(absPath);
  if (cached) return cached;

  const source = readFileSync(absPath, "utf8");
  const { code } = await transformWithOxc(source, absPath, { lang: "ts", sourcemap: false });
  const parsed = parseSync(absPath.replace(/\.ts$/, ".js"), code);
  if (parsed.errors.length > 0) {
    throw new Error(`vite-json-locales: failed to parse ${absPath}: ${parsed.errors[0]?.message ?? "syntax error"}`);
  }

  const scope = new Map<string, unknown>();
  const exports: Record<string, unknown> = {};
  const dir = dirname(absPath);
  const body = parsed.program.body as unknown as readonly AstNode[];

  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration") {
      const spec = String((stmt.source as AstNode).value);
      if (!spec.startsWith(".")) {
        throw new Error(`vite-json-locales: unexpected non-relative import "${spec}" in ${absPath}`);
      }
      const depExports = await evalPureLocaleModule(resolveLocalTs(dir, spec), cache);
      for (const item of stmt.specifiers as readonly AstNode[]) {
        const local = String((item.local as AstNode).name);
        if (item.type === "ImportSpecifier") {
          const imported = propertyKeyName(item.imported as AstNode);
          scope.set(local, depExports[imported]);
        } else if (item.type === "ImportDefaultSpecifier") {
          scope.set(local, depExports.default);
        } else if (item.type === "ImportNamespaceSpecifier") {
          scope.set(local, depExports);
        }
      }
      continue;
    }

    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations as readonly AstNode[]) {
        const id = decl.id as AstNode;
        if (id.type !== "Identifier" || !decl.init) continue;
        scope.set(String(id.name), evalAstExpr(decl.init as AstNode, scope));
      }
      continue;
    }

    if (stmt.type === "ExportNamedDeclaration") {
      const decl = stmt.declaration as AstNode | null;
      if (decl?.type === "VariableDeclaration") {
        for (const item of decl.declarations as readonly AstNode[]) {
          const id = item.id as AstNode;
          if (id.type !== "Identifier" || !item.init) continue;
          const name = String(id.name);
          const value = evalAstExpr(item.init as AstNode, scope);
          scope.set(name, value);
          exports[name] = value;
        }
      }
      for (const item of (stmt.specifiers as readonly AstNode[] | undefined) ?? []) {
        const local = propertyKeyName(item.local as AstNode);
        const exported = propertyKeyName(item.exported as AstNode);
        exports[exported] = scope.get(local);
      }
      continue;
    }

    if (stmt.type === "ExportDefaultDeclaration") {
      exports.default = evalAstExpr(stmt.declaration as AstNode, scope);
    }
  }

  cache.set(absPath, exports);
  return exports;
}

/** Partitions a rest locale tree into disjoint coarse domain packs using `packForNamespace`. */
export function partitionLocaleRest(rest: Record<string, unknown>): Record<LocalePack, Record<string, unknown>> {
  const packs: Record<LocalePack, Record<string, unknown>> = {
    chat: {},
    agents: {},
    workspace: {},
    admin: {},
    public: {},
  };
  for (const key of Object.keys(rest)) {
    const pack = packForNamespace(key);
    packs[pack][key] = rest[key];
  }
  return packs;
}

/** Generates the build-time replacement object for `apps/web/src/i18n/locale-packs.ts`. */
export function buildPackImportersCode(): string {
  const entries = SPLIT_LOCALE_CODES.map((code) => {
    const packEntries = LOCALE_PACKS.map((pack) => {
      const target = JSON.stringify(localePackVirtualId(code, pack));
      return `${JSON.stringify(pack)}: () => import(${target}).then((m) => m.default)`;
    });
    return `${JSON.stringify(code)}: { ${packEntries.join(", ")} }`;
  });
  return `{ ${entries.join(", ")} }`;
}

/**
 * Compiles large pure-data locale modules into `JSON.parse('...')` chunks and splits `en-rest` / `pt-BR-rest` into
 * disjoint route-domain packs without duplicating bytes in `dist/`:
 * - `packages/i18n/src/locales/*.json` -> `export default JSON.parse('...')`
 * - `packages/i18n/src/{en,pt-BR}-boot.ts` -> `export const {enBoot,ptBRBoot} = JSON.parse('...')`
 * - `virtual:doug-locale-pack/locale-{en,pt-BR}-{pack}.js` -> `export default JSON.parse('...')`
 * - `packages/i18n/src/{en,pt-BR}-rest.ts` -> composes its 5 domain packs via `Object.assign`, removing the
 *   cross-language shared chunk and avoiding any duplicate bytes when full locales are imported.
 */
export function jsonLocales(i18nSrcDir?: string): Plugin {
  let packagesI18nSrc = i18nSrcDir ? resolve(i18nSrcDir) : "";
  const evalCache = new Map<string, Record<string, unknown>>();
  const packCache = new Map<SplitLocaleCode, Record<LocalePack, Record<string, unknown>>>();

  async function getPacks(code: SplitLocaleCode): Promise<Record<LocalePack, Record<string, unknown>>> {
    const cached = packCache.get(code);
    if (cached) return cached;
    const file = join(packagesI18nSrc, `${code}-rest.ts`);
    const exportName = code === "en" ? "enRest" : "ptBRRest";
    const mod = await evalPureLocaleModule(file, evalCache);
    const rest = mod[exportName];
    if (!rest || typeof rest !== "object") {
      throw new Error(`vite-json-locales: missing export "${exportName}" in ${file}`);
    }
    const partitioned = partitionLocaleRest(rest as Record<string, unknown>);
    packCache.set(code, partitioned);
    return partitioned;
  }

  return {
    name: "dougbot:json-locales",
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      if (!packagesI18nSrc) {
        packagesI18nSrc = resolve(config.root, "../../packages/i18n/src");
      }
    },
    buildStart() {
      evalCache.clear();
      packCache.clear();
    },
    resolveId(id, importer) {
      if (id.startsWith(PACK_PREFIX)) {
        return RESOLVED_PACK_PREFIX + id.slice(PACK_PREFIX.length);
      }
      if (id.endsWith(".json")) {
        const cleanId = (id.split("?")[0] ?? id).replaceAll("\\", "/");
        const candidate =
          importer && cleanId.startsWith(".")
            ? resolve(dirname(importer.split("?")[0] ?? importer), cleanId).replaceAll("\\", "/")
            : cleanId;
        const jsonMatch = SECONDARY_LOCALE_JSON_RE.exec(candidate);
        if (jsonMatch?.[1]) {
          if (!packagesI18nSrc) packagesI18nSrc = dirname(dirname(candidate));
          return `${RESOLVED_JSON_PREFIX}${jsonMatch[1]}.js`;
        }
      }
      return null;
    },
    async load(id) {
      if (id.startsWith(RESOLVED_JSON_PREFIX)) {
        const tail = id.slice(RESOLVED_JSON_PREFIX.length);
        const match = JSON_ID_RE.exec(tail);
        if (!match?.[1]) return null;
        const jsonPath = join(packagesI18nSrc, "locales", `${match[1]}.json`);
        const parsed: unknown = JSON.parse(readFileSync(jsonPath, "utf8"));
        return `export default ${jsonParseExpression(parsed)};`;
      }

      if (id.startsWith(RESOLVED_PACK_PREFIX)) {
        const tail = id.slice(RESOLVED_PACK_PREFIX.length);
        const match = PACK_ID_RE.exec(tail);
        if (!match) return null;
        const code = match[1];
        const pack = match[2] as LocalePack | undefined;
        if (!code || !isSplitLocale(code) || !pack) return null;
        const packs = await getPacks(code);
        return `export default ${jsonParseExpression(packs[pack])};`;
      }

      const clean = (id.split("?")[0] ?? "").replaceAll("\\", "/");

      const jsonMatch = SECONDARY_LOCALE_JSON_RE.exec(clean);
      if (jsonMatch) {
        const parsed: unknown = JSON.parse(readFileSync(id.split("?")[0] ?? id, "utf8"));
        return `export default ${jsonParseExpression(parsed)};`;
      }

      const bootMatch = BOOT_LOCALE_TS_RE.exec(clean);
      if (bootMatch) {
        const code = bootMatch[1];
        const exportName = code === "en" ? "enBoot" : "ptBRBoot";
        const mod = await evalPureLocaleModule(id.split("?")[0] ?? id, evalCache);
        const data = mod[exportName];
        if (!data || typeof data !== "object") {
          throw new Error(`vite-json-locales: missing export "${exportName}" in ${clean}`);
        }
        return `export const ${exportName} = ${jsonParseExpression(data)};`;
      }

      const restMatch = REST_LOCALE_TS_RE.exec(clean);
      if (restMatch) {
        const code = restMatch[1];
        if (!code || !isSplitLocale(code)) return null;
        if (!packagesI18nSrc) packagesI18nSrc = dirname(id.split("?")[0] ?? id);
        const exportName = code === "en" ? "enRest" : "ptBRRest";
        const imports = LOCALE_PACKS.map(
          (pack, idx) => `import p${idx} from ${JSON.stringify(localePackVirtualId(code, pack))};`,
        );
        const refs = LOCALE_PACKS.map((_, idx) => `p${idx}`).join(", ");
        return `${imports.join("\n")}\nexport const ${exportName} = Object.assign({}, ${refs});\n`;
      }

      return null;
    },
    transform(code, id) {
      const clean = (id.split("?")[0] ?? "").replaceAll("\\", "/");
      if (!LOCALE_PACKS_RUNTIME_RE.test(clean)) return null;
      if (!code.includes(PACK_IMPORTERS_MARKER)) {
        throw new Error(`vite-json-locales: expected marker "${PACK_IMPORTERS_MARKER}" in ${clean}`);
      }
      return {
        code: code.replace(PACK_IMPORTERS_MARKER, buildPackImportersCode()),
        map: null,
      };
    },
  };
}
