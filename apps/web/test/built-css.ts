import { join } from "node:path";
import { type ChildNode, parse, type Rule } from "postcss";
import { build } from "vite";

const WEB = join(import.meta.dir, "..");

/**
 * Stylesheets as the production build writes them: Vite's own CSS pipeline (its minifier and targets). The app's
 * own unless `inputs` names others (paths under apps/web, a page's or a component's), built together.
 */
export function builtCss(...inputs: string[]) {
  // All tests in this run read the same production entry. Page-specific builds
  // still run with their exact input order and chunk boundaries.
  if (!inputs.length || (inputs.length === 1 && inputs[0] === "src/styles.css")) {
    app ??= compile(["src/styles.css"]).catch((error) => {
      app = undefined;
      throw error;
    });
    return app;
  }
  return compile(inputs);
}
let app: Promise<string> | undefined;

async function compile(inputs: string[]) {
  const out = await build({
    configFile: false,
    logLevel: "silent",
    root: WEB,
    build: {
      write: false,
      rollupOptions: { input: inputs.map((i) => join(WEB, i)) },
    },
  });
  return (Array.isArray(out) ? out : [out])
    .flatMap((o) => ("output" in o ? o.output : []))
    .flatMap((o) => (o.type === "asset" && o.fileName.endsWith(".css") ? [String(o.source)] : []))
    .join("\n");
}

/** A block's condition as the minifier writes it: `(max-width: 720px)` as `(width<=720px)`, spaces out. */
const condition = (query: string) =>
  query.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|\(\s*(max|min)-(width|height)\s*:\s*([\d.]+px)\s*\)|\s+/g,
    (token, bound, axis, size) =>
      bound ? `(${axis}${bound === "max" ? "<=" : ">="}${size})` : token.trim() ? token : "",
  );

/** Keep quoted attribute values intact. In particular, :not(.a) .b and :not(.a).b differ. */
function normal(selector: string) {
  return selector
    .trim()
    .replace(
      /=(?:"([\w-]+)"|'([\w-]+)')|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|::(?:before|after)\b|\s*([>+~,])\s*|\(\s*|\s*\)|\s+/g,
      (token, double, single, join) => {
        if (double || single) return `=${double || single}`;
        if (join) return join;
        if (token.startsWith("::")) return token.slice(1);
        if (token.startsWith("\\")) return token;
        return token.trim() || " ";
      },
    );
}

type Pair = readonly [string, string];
type Style = { selectors: string[]; declarations: Pair[] };
const pairs = (r: Rule) =>
  r.nodes.flatMap((d) =>
    d.type === "decl" ? [[d.prop, d.value + (d.important ? (d.raws.important ?? " !important") : "")] as const] : [],
  );

function parseSheet(css: string) {
  const root = parse(css);
  if (css.includes("/*"))
    root.walkComments((c) => {
      c.remove();
    });
  return root;
}

/** Source selectors and enclosing queries for cross-file checks. Keyframe stops aren't elements. */
export function sourceRules(css: string) {
  const result: (Style & { media: string[] })[] = [];
  parseSheet(css).walkRules((rule) => {
    const media: string[] = [];
    for (let n = rule.parent; n && n.type !== "root"; n = n.parent) {
      if (n.type !== "atrule") continue;
      if (n.name.endsWith("keyframes")) return;
      if (n.name === "media") media.unshift(n.params);
    }
    const selectors = rule.selectors.map((s) =>
      s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|\s+/g, (token) => (token.trim() ? token : " ")),
    );
    result.push({ selectors, media, declarations: pairs(rule) });
  });
  return result;
}

function readSheet(css: string) {
  const root = parseSheet(css);
  const all: Style[] = [];
  // Minified builds rarely have comments. Use their source spans directly when
  // no comments were removed. PostCSS offsets refer to its BOM-free input.
  const hasComments = css.includes("/*");
  const text = (node: ChildNode) => {
    const source = node.source;
    return source?.start && source.end && !hasComments
      ? source.input.css.slice(source.start.offset, source.end.offset)
      : node.toString();
  };
  const blocks = new Map<string, string>();
  const base: string[] = [];
  function walk(nodes: ChildNode[], unconditional: boolean) {
    for (const node of nodes) {
      if (node.type === "atrule" && node.nodes) {
        const key = condition(`@${node.name} ${node.params}`);
        const block = text(node);
        // A quoted parameter can itself contain an opening brace.
        const header =
          1 + node.name.length + (node.raws.afterName?.length ?? 0) + (node.raws.params?.raw ?? node.params).length;
        const body = block.slice(block.indexOf("{", header) + 1, -1);
        blocks.set(key, `${blocks.get(key) ?? ""}${body}\n`);
        walk(node.nodes, unconditional && node.name === "layer");
      } else if (node.type === "rule") {
        if (unconditional) base.push(text(node));
        all.push({ selectors: node.selectors.map(normal), declarations: pairs(node) });
      }
    }
  }
  walk(root.nodes, true);
  // Whole-sheet checks never look up individual selectors.
  let index: Map<string, Pair[]> | undefined;
  function lookup(selector: string) {
    if (!index) {
      index = new Map();
      for (const { selectors, declarations } of all) {
        for (const key of selectors.length > 1 ? new Set(selectors) : selectors) {
          const prior = index.get(key);
          index.set(key, prior ? prior.concat(declarations) : declarations);
        }
      }
    }
    return index.get(selector) ?? [];
  }
  return { all, lookup, blocks, base: base.join("") };
}

// A handful of large sheets recur throughout the suite. Bound memory when
// checking every component or generating many distinct property examples.
const recent = new Map<string, ReturnType<typeof readSheet>>();
function sheet(css: string) {
  let found = recent.get(css);
  if (found) recent.delete(css);
  else {
    found = readSheet(css);
    if (recent.size === 8) recent.delete(recent.keys().next().value as string);
  }
  recent.set(css, found);
  return found;
}

export const topLevel = (css: string) => sheet(css).base;
export const atRule = (css: string, block: string) => sheet(css).blocks.get(condition(block)) ?? "";

const copy = (pairs: Pair[]) => pairs.map(([p, v]) => [p, v] as const);
export function rules(css: string) {
  return sheet(css).all.map(({ selectors, declarations }) => ({
    selectors: [...selectors],
    declarations: copy(declarations),
  }));
}

export function declarations(css: string, selector: string) {
  return copy(sheet(css).lookup(normal(selector)));
}
