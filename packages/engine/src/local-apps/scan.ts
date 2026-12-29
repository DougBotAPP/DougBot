import { createHash } from "node:crypto";
import { z } from "zod";
import { ValidationError } from "../errors";
import { type DlpConfig, scanDlpText } from "../guardrails-dlp";
import { carriesCredential, redactCredentials, scrubSignIns } from "../tool-detail";
import {
  type AppManifestV1,
  type AppScanFinding,
  type AppScanReport,
  type AppVisibility,
  LOCAL_APP_HTML_MAX_BYTES,
  validateUses,
} from "./types";

export const APP_SCANNER_VERSION = 1;
const APP_DLP: DlpConfig = {
  mode: "block",
  scope: "all_tools",
  customTerms: [],
  detectors: { cpf: true, cnpj: true, creditCard: true, email: true, phoneBr: true, pixKey: false },
};
// The generic Pix matcher can backtrack over long runs of letters. Limit free-form
// context here. The other detectors still handle email, phone and tax IDs independently.
const PIX_KEY =
  /\bpix\b[^\n<>]{0,288}?(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|\d{11,14}|\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\+?55[\s-]?\(?\d{2}\)?[\s-]?\d{4,5}[\s-]?\d{4})/gi;
export function scanAppDlpText(text: string) {
  const masked = text.replace(PIX_KEY, "[PIX]");
  const result = scanDlpText(masked, APP_DLP);
  return { matched: masked !== text || result.matched, redacted: result.redacted };
}
/** "Basic plan" is words: a header's value mixes cases, digits or signs. */
export const withoutPlainBasic = (text: string) =>
  text.replace(/\b[Bb](?:asic|ASIC)(\s+)(?=[A-Za-z]?[a-z]+(?![\w+/=~-]|\.\w))/g, "Plain$1");

function hasPersonalData(text: string) {
  // Bound the match list on pages containing many addresses. Overlap includes the Pix context.
  for (let at = 0; at < text.length; at += 8192) {
    if (scanAppDlpText(text.slice(at, at + 8704)).matched) return true;
  }
  return false;
}
const identifier = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  .refine((k) => k !== "constructor" && k !== "prototype");
const manifestSchema = z
  .strictObject({
    version: z.literal(1),
    description: z.string().max(2048).optional(),
    libs: z
      .array(z.enum(["three", "chart"]))
      .max(2)
      .optional(),
    uses: z.array(z.string().max(193)).max(32).optional(),
    collections: z
      .array(
        z.strictObject({
          name: identifier,
          preset: z.enum(["personal", "shared", "published", "inbox", "team"]),
          fields: z.record(identifier, z.enum(["string", "number", "boolean", "date", "json"])),
          approvedWriteFields: z.array(identifier).max(100).optional(),
        }),
      )
      .max(20)
      .optional(),
    actions: z
      .array(
        z.strictObject({ name: identifier, label: z.string().max(160).optional(), collection: identifier.optional() }),
      )
      .max(32)
      .optional(),
  })
  .refine((m) => {
    const names = new Set(m.collections?.map((c) => c.name));
    return (
      names.size === (m.collections?.length ?? 0) &&
      new Set(m.actions?.map((a) => a.name)).size === (m.actions?.length ?? 0) &&
      !m.actions?.some((a) => a.collection && !names.has(a.collection)) &&
      !m.collections?.some(
        (c) => Object.keys(c.fields).length > 100 || c.approvedWriteFields?.some((k) => !Object.hasOwn(c.fields, k)),
      ) &&
      (!m.uses || JSON.stringify(validateUses(m.uses)) === JSON.stringify(m.uses))
    );
  });
export function validateAppManifest(raw: unknown): AppManifestV1 {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError("Invalid app manifest", "local_app.invalid_manifest");
  return parsed.data;
}
export function versionManifest(raw: unknown, uses: string[]): AppManifestV1 {
  if (raw && typeof raw === "object" && Object.keys(raw).length) return validateAppManifest(raw);
  return { version: 1, uses };
}
export function appHtmlHash(html: string) {
  return createHash("sha256").update(html).digest("hex");
}

const NAMED: Record<string, string> = {
  amp: "&",
  apos: "'",
  colon: ":",
  commat: "@",
  equals: "=",
  gt: ">",
  lpar: "(",
  lt: "<",
  newline: "\n",
  period: ".",
  quot: '"',
  rpar: ")",
  sol: "/",
  tab: "\t",
};
/** As a browser reads an attribute: a number needs no semicolon. */
const decoded = (text: string) =>
  text.replace(/&(?:#(x[\da-f]{1,6}|\d{1,7});?|([a-z]{2,7});)/gi, (all, n: string | undefined, name: string) =>
    n
      ? String.fromCodePoint(Math.min(0x10ffff, Number(n[0]?.toLowerCase() === "x" ? `0${n}` : n)))
      : (NAMED[name.toLowerCase()] ?? all),
  );

const linesOnly = (text: string) => text.replace(/[^\n]/g, " ");
/** By index: a pattern would read the rest of the page again from each opening that nothing closes. */
function withoutComments(text: string) {
  let out = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("/*", at);
    const close = open < 0 ? -1 : text.indexOf("*/", open + 2);
    if (close < 0) return out + text.slice(at);
    out += text.slice(at, open) + linesOnly(text.slice(open, close + 2));
    at = close + 2;
  }
}
/** The same code with what hides a name undone: comments, strings in pieces, escaped letters, optional calls. */
const plainCode = (text: string) =>
  withoutComments(text)
    .replace(/["'`]\s*\+\s*["'`]/g, (s) => s.replace(/[^\n]/g, ""))
    .replace(/\\(?:x([2-7][\da-f])|u00([2-7][\da-f])|u\{0{0,6}([2-7][\da-f])\})/gi, (_, a, b, c) =>
      String.fromCharCode(Number.parseInt(a ?? b ?? c, 16)),
    )
    .replace(/\?\.(?=\s*[([])/g, "")
    .replace(/\?\./g, ".");
const plainStyle = (text: string) =>
  withoutComments(text).replace(/\\([\da-f]{1,6})\s?/gi, (_, n: string) =>
    String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(n, 16))),
  );

interface PageElement {
  name: string;
  attrs: Map<string, string>;
}
/** What the browser would run, style and fetch, by a real HTML parser: a pattern is lost at `title=">"`. */
function readPage(html: string) {
  const elements: PageElement[] = [];
  let code = "";
  let style = "";
  let runs = false;
  new HTMLRewriter()
    .on("*", {
      element(el) {
        const attrs = new Map<string, string>();
        for (const [name, value] of el.attributes) {
          const key = name.toLowerCase();
          if (!attrs.has(key)) attrs.set(key, decoded(value));
        }
        const name = el.tagName.toLowerCase().replace(/^svg:/, "");
        elements.push({ name, attrs });
        // A block of data never runs.
        if (name === "script") runs = !/json/i.test(attrs.get("type") ?? "");
        for (const [key, value] of attrs) if (key.startsWith("on")) code += `\n${value}\n`;
        style += `\n${attrs.get("style") ?? ""}`;
      },
    })
    .on("script", {
      text(chunk) {
        if (runs) code += chunk.text + (chunk.lastInTextNode ? "\n" : "");
      },
    })
    .on("style", {
      text(chunk) {
        style += chunk.text;
      },
    })
    .transform(html);
  // A piece of code or style handed over with no page around it.
  return elements.length ? { elements, code, style } : { elements, code: html, style: html };
}

const QUOTE = "[\"'`]";
const NETWORK = "fetch|XMLHttpRequest|WebSocket|WebTransport|EventSource|sendBeacon|(?:webkit)?RTCPeerConnection";
const HIDDEN_LETTER = String.raw`\\(?:x|u00|u\{0*)(?:3\d|4[1-9a-f]|5[\daf]|6[1-9a-f]|7[\da])\}?`;
const unsafeCode: Array<[string, RegExp]> = [
  ["external_script", /(?<![\w$.])import\s*\(|\bimportScripts\s*\(|<script\b[^<>]*\bsrc\s*=/],
  [
    "external_script",
    /(?:^|[;}\r\n])[^\S\r\n]*(?:import\s*(?:["'`]|(?:[\w$]+\s*(?:,\s*)?)?[{*]|[\w$]+\s+from\b)|export\s*(?:\*[^;"'`]{0,160}|\{[^{}]{0,4000}\}\s*)from\b)/,
  ],
  [
    "dynamic_code",
    /\beval\s*(?:[(`),;\]}]|\.\s*(?:call|apply|bind)\b)|=\s*eval\b|\b(?:setTimeout|setInterval)\s*\(\s*["'`]/,
  ],
  [
    "dynamic_code",
    /\b(?:Async|Generator|AsyncGenerator)?Function\s*(?:[(`]|\.\s*(?:call|apply|bind|constructor|prototype\s*\.\s*constructor)\b)|[=,(:[]\s*Function\s*[;,)\]}]/,
  ],
  [
    "dynamic_code",
    /\.\s*constructor\s*(?:\(\s*["'`]|\.\s*constructor\b)|\bgetPrototypeOf\s*\(\s*(?:async\b|function\b)|\bcreateElement(?:NS)?\s*\([^()]{0,80}["'`]script["'`]/i,
  ],
  ["dynamic_code", new RegExp(`${QUOTE}(?:eval|Function)${QUOTE}`)],
  ["document_access", /\bdocument\s*(?:\.\s*|\[\s*["'`])(?:write(?:ln)?|cookie)\b|\bcookieStore\b/],
  ["frame_navigation", /\b(?:parent|top)\s*(?:\.\s*|\[\s*["'`])location\b/],
  [
    "external_request",
    /(?<![\w$.-])fetch\s*(?:\(|\.\s*(?:call|apply|bind)\b)|\b(?:window|self|globalThis)\s*\.\s*fetch\b|=\s*fetch\s*[;,)\r\n]/,
  ],
  ["external_request", /\b(?:XMLHttpRequest|WebTransport|sendBeacon|(?:webkit)?RTCPeerConnection)\b/],
  ["external_request", /\b(?:WebSocket|EventSource)\s*\(/],
  ["external_request", new RegExp(`\\[\\s*${QUOTE}(?:${NETWORK})${QUOTE}\\s*\\]`)],
  [
    "external_request",
    /\blocation\s*(?:\.\s*(?:href|assign|replace)\s*)?[=(]\s*["'`]\s*(?:https?:)?\/\/|\.\s*action\s*=\s*["'`]\s*(?:https?:)?\/\//i,
  ],
  ["sensitive_input", /\btype\s*[=:]\s*["'`]password["'`]|["'`]type["'`]\s*,\s*["'`]password["'`]/i],
  ["sensitive_input", /<input\b[^<>]*\b(?:password|cc-(?:number|csc|exp)|card[-_ ]?number|cvv|cvc)\b/i],
  ["obfuscated_script", new RegExp(`(?:${HIDDEN_LETTER}){3,}`, "i")],
  [
    "obfuscated_script",
    /\b(?:atob|unescape)\s*\(|\bfrom(?:CharCode|CodePoint)\s*(?:\.\s*(?:call|apply)\b|\(\s*(?:\.\.\.|\d+\s*,\s*\d+\s*,\s*\d+))|_0x[\da-f]{3,}|["'`]\s*javascript\s*:|\[\s*["'`]constructor["'`]\s*\]/i,
  ],
];
const MESSAGES: Record<string, string> = {
  external_script:
    "Use only the bundled libraries, by their globals THREE and Chart. Imports and outside scripts are off.",
  external_stylesheet: "Inline the stylesheet.",
  external_request: "An app has no way out to the network or to another page. Keep data in doug.db.",
  dynamic_code: "Dynamic code is disabled.",
  document_access: "Document writes and cookies are disabled.",
  frame_navigation: "Parent navigation is disabled.",
  sensitive_input: "Do not collect passwords or card details.",
  obfuscated_script: "Remove encoded or obfuscated scripts.",
};

/** An address as the browser reads it: no line breaks or tabs, a backslash is a slash. */
const addressOf = (value: string | undefined) =>
  [...(value ?? "")]
    .filter((ch) => ch > "\u001f")
    .join("")
    .trim()
    .replaceAll("\\", "/");
const outward = (address: string) => /^(?:https?:|\/\/)/i.test(address);
const SENSITIVE_FIELD =
  /(?:^|[^a-z])(?:password|passwd|passcode|senha|contrase[nñ]a|cvv|cvc|card[-_ ]?(?:number|num)|n[uú]mero d[oe] cart[aã]o)(?:$|[^a-z])/i;

/** Equivalent to `/^javascript:(?!\s*(?:void\s*\(?\s*0\s*\)?)?\s*;?\s*$)/i` in linear time. */
function isExecutableJavascriptUrl(address: string): boolean {
  if (address.length < 11 || address.slice(0, 11).toLowerCase() !== "javascript:") return false;
  let s = address.slice(11).trim();
  if (s.endsWith(";")) s = s.slice(0, -1).trimEnd();
  if (!s) return false;
  if (s.length < 5 || s.slice(0, 4).toLowerCase() !== "void") return true;
  let t = s.slice(4).trimStart();
  if (t.startsWith("(")) t = t.slice(1).trimStart();
  if (!t.startsWith("0")) return true;
  t = t.slice(1).trimStart();
  if (t.startsWith(")")) t = t.slice(1);
  return t.length > 0;
}

function elementFindings({ name, attrs }: PageElement): Array<[code: string, severity: "warn" | "block", at: string]> {
  const out: Array<[string, "warn" | "block", string]> = [];
  const value = (key: string) => attrs.get(key) ?? "";
  const link = addressOf(attrs.get("href") ?? attrs.get("xlink:href"));
  const src = addressOf(attrs.get("src"));
  if (name === "script") {
    if (src || link) out.push(["external_script", "block", src || link]);
    if (/speculationrules/i.test(value("type"))) out.push(["external_request", "block", value("type")]);
    return out;
  }
  for (const key of ["href", "xlink:href", "src", "action", "formaction"]) {
    const address = addressOf(attrs.get(key));
    if (isExecutableJavascriptUrl(address)) out.push(["obfuscated_script", "block", value(key)]);
    else if (key.endsWith("action") && address && !/^(?:#|javascript:)/i.test(address))
      out.push(["external_request", "block", value(key)]);
  }
  if (name === "link" && link) {
    const rel = value("rel").toLowerCase();
    if (/\bstylesheet\b/.test(rel)) out.push(["external_stylesheet", "block", value("href")]);
    else if (/\b(?:modulepreload|preload|prefetch|prerender|preconnect|dns-prefetch)\b/.test(rel))
      out.push(["external_request", "block", value("href")]);
  }
  if (
    (name === "base" && link) ||
    (name === "meta" && value("http-equiv").trim().toLowerCase() === "refresh") ||
    (/^(?:iframe|frame|object|embed|portal|fencedframe)$/.test(name) &&
      (src || attrs.has("srcdoc") || value("data").trim()))
  )
    out.push(["external_request", "block", `<${name}`]);
  if (/^(?:input|textarea|select)$/.test(name)) {
    const kind = value("type").trim().toLowerCase();
    const words = ["name", "id", "placeholder", "aria-label"]
      .map((key) => value(key).replace(/([a-z])([A-Z])/g, "$1-$2"))
      .join(" | ");
    if (
      kind === "password" ||
      /\b(?:cc-(?:number|csc|exp)|(?:current|new)-password)/i.test(value("autocomplete")) ||
      (!/^(?:checkbox|radio|button|submit|reset|range|color)$/.test(kind) && SENSITIVE_FIELD.test(words))
    )
      out.push(["sensitive_input", "block", `<${name}`]);
  }
  const sources = [link, src, addressOf(attrs.get("poster")), ...value("srcset").split(",").map(addressOf)];
  const outside = sources.find(outward);
  if (outside) out.push(["external_url", "warn", outside]);
  return out;
}

const SECRET_WORD = /(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*/gi;
/** A name given a value in quotes, or one that reads like a key. `token = next()` and `token: "two words"` hold none. */
const SECRET_VALUE =
  /["'`](?!\$\{|--|#|var\()[^"'`\s]{6,}["'`]|(?=[A-Za-z_-]*\d)(?=[\d_-]*[A-Za-z])[\w-]{6,}(?![\w(.[-])/y;
function sourceHoldsCredential(text: string) {
  let masked = "";
  let at = 0;
  for (const m of text.matchAll(SECRET_WORD)) {
    const end = m.index + m[0].length;
    SECRET_VALUE.lastIndex = end;
    if (SECRET_VALUE.test(text)) continue;
    masked += `${text.slice(at, m.index)}name `;
    at = end;
  }
  masked = withoutPlainBasic(masked + text.slice(at));
  return (
    carriesCredential(text) ||
    redactCredentials(masked) !== masked ||
    scrubSignIns(masked, "***").found > 0 ||
    /["'](?:password|secret|token|api[_-]?key)["']\s*:\s*["'][^"'\s]+["']/i.test(text)
  );
}

/** A preflight has no wall clock. The release transaction stamps the persisted report. */
export function scanApp(
  html: string,
  manifest: AppManifestV1,
  visibility: AppVisibility,
  scannedAt = "",
): AppScanReport {
  const findings: AppScanFinding[] = [];
  const add = (code: string, message: string, severity: "warn" | "block" = "block", found = "") => {
    if (findings.some((f) => f.code === code)) return;
    const index = found ? html.indexOf(found) : -1;
    findings.push({
      code,
      message,
      severity,
      ...(index < 0 ? {} : { line: html.slice(0, index).split("\n").length }),
    });
  };
  const parsed = manifestSchema.safeParse(manifest);
  if (!parsed.success) add("invalid_manifest", "The app manifest is invalid.");
  const m = parsed.data ?? { version: 1 as const };
  const report = () => {
    const blocked = findings.some((f) => f.severity === "block");
    return {
      scannerVersion: APP_SCANNER_VERSION,
      ok: !blocked,
      blocked,
      findings,
      htmlSha256: appHtmlHash(html),
      scannedAt,
    };
  };
  if (!html.trim() || Buffer.byteLength(html) > LOCAL_APP_HTML_MAX_BYTES) {
    add("invalid_html", "The page is empty or too large.");
    return report();
  }
  let page: ReturnType<typeof readPage>;
  try {
    page = readPage(html);
  } catch {
    add("invalid_html", "The page could not be read as HTML.");
    return report();
  }
  const codes = [...new Set([page.code, plainCode(decoded(page.code))])];
  for (const [code, re] of unsafeCode) {
    for (const text of codes) {
      const match = re.exec(text);
      if (match) add(code, MESSAGES[code] ?? code, "block", match[0].trim());
    }
  }
  const styles = [page.style, plainStyle(page.style)];
  for (const text of styles) {
    const match = /@import\b/i.exec(text);
    if (match) add("external_stylesheet", MESSAGES.external_stylesheet ?? "", "block", match[0]);
  }
  const links = "Review external links and images.";
  for (const element of page.elements)
    for (const [code, severity, at] of elementFindings(element)) add(code, MESSAGES[code] ?? links, severity, at);

  const uses = m.uses ?? [];
  const source = plainCode(decoded(html));
  const outside = visibility === "public" || visibility === "invited";
  if (outside && (uses.some((u) => u !== "state") || /\b(?:doug|dougbot)\s*\.\s*connectors\b/.test(source)))
    add("workspace_connector", "Workspace connectors require workspace access.");
  for (const text of new Set([html, source])) {
    for (const call of text.matchAll(/\b(?:doug|dougbot)\s*\.\s*(db\s*\.\s*collection|connectors\s*\.\s*call)\s*\(/g)) {
      const args = text.slice(call.index + call[0].length, call.index + call[0].length + 512);
      if (call[1]?.startsWith("db")) {
        const name = /^\s*(["'`])([\w-]+)\1\s*\)/.exec(args)?.[2];
        if (!name || !m.collections?.some((c) => c.name === name))
          add("undeclared_collection", "Declare the collection in the manifest.", "block", call[0] + args.slice(0, 70));
      } else {
        const pair = /^\s*(["'`])([\w-]+)\1\s*,\s*(["'`])([\w.:-]+)\3\s*[,)]/.exec(args);
        if (!pair || !uses.includes(`${pair[2]}:${pair[4]}`))
          add("undeclared_connector", "Declare the connector and tool in the manifest.", "block", call[0]);
      }
    }
  }
  const texts = [...new Set([`${source}\n${JSON.stringify(manifest)}`, html])];
  if (texts.some(sourceHoldsCredential)) add("credential", "Remove credentials from the app.");
  if (outside && texts.some(hasPersonalData))
    add("pii", "Review possible personal data before public release.", "warn");
  if (m.collections?.some((c) => c.preset === "inbox")) add("inbox", "Review who can submit to the inbox.", "warn");
  if (m.collections?.some((c) => c.preset === "published"))
    add("published", "Review the fields exposed to readers.", "warn");
  const outwardStyle = styles
    .map((text) => /(?:\burl\(\s*["']?|\bimage-set\(\s*["'])\s*(?:https?:)?\/\//i.exec(text))
    .find(Boolean);
  const outwardCode = codes
    .map((text) => /\.\s*(?:src|srcset|poster)\s*=\s*["'`]\s*(?:https?:)?\/\//i.exec(text))
    .find(Boolean);
  const external = outwardStyle ?? outwardCode;
  if (external) add("external_url", links, "warn", external[0]);
  return report();
}
