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

const unsafe: Array<[string, RegExp, string]> = [
  [
    "external_script",
    /<script\b[^<>]*\b(?:src|href)\s*=|\bimport\s*(?:\(|["']|[^;\n<>]{1,160}\bfrom\s*["'])/i,
    "Use only bundled libraries.",
  ],
  [
    "external_stylesheet",
    /<link\b(?=[^<>]*\brel\s*=\s*["']?[^<>]*stylesheet)[^<>]*\bhref\s*=|@import\s/i,
    "Inline the stylesheet.",
  ],
  ["dynamic_code", /\b(?:eval|Function)\s*\(|\b(?:setTimeout|setInterval)\s*\(\s*["']/, "Dynamic code is disabled."],
  [
    "document_access",
    /\bdocument\s*(?:\.\s*|\[\s*["'])(?:write(?:ln)?|cookie)\b/i,
    "Document writes and cookies are disabled.",
  ],
  ["frame_navigation", /\b(?:parent|top)\s*(?:\.\s*|\[\s*["'])location\b/i, "Parent navigation is disabled."],
  [
    "sensitive_input",
    /<input\b[^<>]*(?:\bpassword\b|\bcc-(?:number|csc|exp)|\bcard[-_ ]?number\b|\bcvv\b)/i,
    "Do not collect passwords or card details.",
  ],
  [
    "obfuscated_script",
    /\\u(?:\{[\da-f]+\}|[\da-f]{4})(?=[\w$\\])|\b(?:atob|unescape|fromCharCode|fromCodePoint)\s*\(|(?:\\(?:x[\da-f]{2}|u[\da-f]{4})){3,}|_0x[\da-f]{3,}|javascript\s*:|\[\s*["'](?:eval|Function|constructor)["']\s*\]/i,
    "Remove encoded or obfuscated scripts.",
  ],
];

/** A preflight has no wall clock. The release transaction stamps the persisted report. */
export function scanApp(
  html: string,
  manifest: AppManifestV1,
  visibility: AppVisibility,
  scannedAt = "",
): AppScanReport {
  const findings: AppScanFinding[] = [];
  const add = (code: string, message: string, severity: "warn" | "block" = "block", index?: number) => {
    if (findings.some((f) => f.code === code)) return;
    findings.push({
      code,
      message,
      severity,
      ...(index === undefined ? {} : { line: html.slice(0, index).split("\n").length }),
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
  const decoded = html.replace(/&#(x[\da-f]{1,6}|\d{1,7});?/gi, (_, n: string) =>
    String.fromCodePoint(Math.min(0x10ffff, Number(n[0]?.toLowerCase() === "x" ? `0${n}` : n))),
  );
  const source = decoded
    .replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, " "))
    .replace(/(["'])\s*\+\s*\1/g, "")
    .replace(/\?\./g, ".");
  for (const [code, re, message] of unsafe) {
    const match = re.exec(html) ?? re.exec(decoded) ?? re.exec(source);
    if (match) add(code, message, "block", match.index);
  }
  const uses = m.uses ?? [];
  const outside = visibility === "public" || visibility === "invited";
  if (outside && (uses.some((u) => u !== "state") || /\b(?:doug|dougbot)\s*\.\s*connectors\b/.test(source)))
    add("workspace_connector", "Workspace connectors require workspace access.");
  for (const call of source.matchAll(/\b(?:doug|dougbot)\s*\.\s*(db\s*\.\s*collection|connectors\s*\.\s*call)\s*\(/g)) {
    const args = source.slice(call.index + call[0].length, call.index + call[0].length + 512);
    if (call[1]?.startsWith("db")) {
      const name = /^\s*(["'])([\w-]+)\1\s*\)/.exec(args)?.[2];
      if (!name || !m.collections?.some((c) => c.name === name))
        add("undeclared_collection", "Declare the collection in the manifest.", "block", call.index);
    } else {
      const pair = /^\s*(["'])([\w-]+)\1\s*,\s*(["'])([\w.:-]+)\3\s*[,)]/.exec(args);
      if (!pair || !uses.includes(`${pair[2]}:${pair[4]}`))
        add("undeclared_connector", "Declare the connector and tool in the manifest.", "block", call.index);
    }
  }
  const text = `${source}\n${JSON.stringify(manifest)}`;
  const sensitive = (text: string) =>
    carriesCredential(text) ||
    redactCredentials(text) !== text ||
    scrubSignIns(text, "***").found ||
    /["'](?:password|secret|token|api[_-]?key)["']\s*:\s*["'][^"']+/i.test(text);
  if (sensitive(text) || (source !== html && sensitive(html))) add("credential", "Remove credentials from the app.");
  if (visibility === "public" && (hasPersonalData(text) || (source !== html && hasPersonalData(html))))
    add("pii", "Review possible personal data before public release.", "warn");
  if (m.collections?.some((c) => c.preset === "inbox")) add("inbox", "Review who can submit to the inbox.", "warn");
  if (m.collections?.some((c) => c.preset === "published"))
    add("published", "Review the fields exposed to readers.", "warn");
  const external = /<(?:a|img)\b[^<>]*\b(?:href|src)\s*=\s*["']?\s*(?:https?:)?\/\//i.exec(source);
  if (external) add("external_url", "Review external links and images.", "warn", external.index);
  return report();
}
