import { htmlToText } from "@dougbot/adapters";
import { and, type Executor, eq, inArray, or, schema, sql } from "@dougbot/db";
import { isOutboundMessageTool, ownName } from "./approval-drafts";
import type { ApprovalEmail, ApprovalEmailFile } from "./approvals";
import type { ConnectorConnection } from "./connectors/connections";
import { withoutReplyPrefix } from "./mail/preview";
import type { Approval } from "./tools/gateway";

/**
 * An email a connected app would send (Resend, Gmail through Composio…), read from its call, so its request shows the
 * email with its files as a mailbox's does, never a run of text with the rest left out. And the files any email carries:
 * their name, type and size, a Drive file's id when it is one, also where the call names a file only by the id its own
 * service gave it on an earlier upload.
 */

const { agentRunSteps, artifacts } = schema;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** An address alone or after a name ("Ana <ana@acme.com>"). */
const ADDRESS = /[^\s@<>]@[^\s@<>]+\.[^\s@<>]/;

const TO = ["to", "recipient_email", "recipient", "recipients", "to_recipients", "to_email", "to_emails"];
const CC = ["cc", "cc_recipients", "cc_emails"];
const BCC = ["bcc", "bcc_recipients", "bcc_emails"];
const FROM = ["from", "from_email", "sender"];
const REPLY_TO = ["replyTo", "reply_to"];
const HTML = ["html", "html_body", "htmlBody", "body_html"];
const WORDS = ["text", "body", "message", "content", "message_body"];
const SCHEDULED = ["scheduledAt", "scheduled_at", "send_at"];
const FILES = ["attachments", "attachment", "files"];

const first = (p: Record<string, unknown>, keys: readonly string[]) => keys.map((k) => p[k]).find((v) => v != null);

/** Splits comma/semicolon-separated addresses only after an `@domain` token (never inside `"Silva, Ana <...>"`). */
function splitAddresses(raw: string): string[] {
  if (!raw.includes("@")) {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "," && ch !== ";") continue;
    let j = i - 1;
    while (j >= start && /\s/.test(raw[j] ?? "")) j--;
    let hasAt = false;
    for (let k = j; k >= start; k--) {
      const c = raw[k] ?? "";
      if (c === "," || c === ";" || /\s/.test(c)) break;
      if (c === "@" && k < j) hasAt = true;
    }
    if (hasAt) {
      const part = raw.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** A recipient as the call writes it: a string, an object with its address, or a list of either. */
function people(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(people);
  // A comma parts two addresses, never a name from its own ("Silva, Ana <ana@acme.com>").
  if (typeof v === "string") return splitAddresses(v);
  if (!isRecord(v)) return [];
  return people(v.email ?? v.address ?? (isRecord(v.emailAddress) ? v.emailAddress.address : undefined));
}

const bytesOf = (base64: string) => {
  const data = base64.slice(base64.startsWith("data:") ? base64.indexOf(",") + 1 : 0).replace(/\s+/g, "");
  return Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
};

/** A file as read from the call; `ref`: the id to look its name up by. */
type ReadFile = ApprovalEmailFile & { ref?: string };
export type ReadEmail = Omit<ApprovalEmail, "files"> & { files: ReadFile[] };

function fileOf(v: unknown): ReadFile | null {
  if (typeof v === "string") {
    const value = v.trim().replace(/^drive:/i, "");
    if (!value) return null;
    if (UUID.test(value)) return { name: "", contentType: null, bytes: null, artifactId: value, ref: value };
    const base = /^(https?:|\.{0,2}\/|~\/)|^[^\s/]+\.[a-z0-9]{1,8}$/i.test(value) ? value.split(/[?#]/)[0] : "";
    return { name: base?.split("/").pop() ?? "", contentType: null, bytes: null, artifactId: null };
  }
  if (!isRecord(v)) return null;
  const address = text(v.url) || text(v.path) || text(v.link);
  const drive = /^drive:(.+)$/i.exec(address)?.[1] ?? "";
  const content = text(v.content) || text(v.contentBytes) || text(v.data);
  const size = v.sizeBytes ?? v.size;
  const ref = drive || text(v.fileId) || text(v.file_id) || text(v.id);
  return {
    name: text(v.filename) || text(v.fileName) || text(v.name) || (drive ? "" : (fileOf(address)?.name ?? "")),
    contentType: text(v.contentType) || text(v.content_type) || text(v.mimeType) || text(v.mimetype) || null,
    bytes: typeof size === "number" ? size : content ? bytesOf(content) : null,
    artifactId: UUID.test(drive) ? drive : null,
    ...(ref ? { ref } : {}),
  };
}

const filesOf = (p: Record<string, unknown>) =>
  FILES.flatMap((k) => (Array.isArray(p[k]) ? (p[k] as unknown[]) : [p[k]]))
    .map(fileOf)
    .filter((f): f is ReadFile => f !== null);

/** Null: the call doesn't send, answer or draft an email. */
export function connectorEmail(
  row: Pick<Approval, "tool" | "params">,
  connection: Pick<ConnectorConnection, "connector" | "label" | "toolPrefix"> & { account: string | null },
): ReadEmail | null {
  const own = ownName(row.tool, connection);
  const inner = row.params.arguments;
  const wrapped = typeof row.params.name === "string" && isRecord(inner);
  const name = wrapped ? (row.params.name as string) : own;
  const p = wrapped ? (inner as Record<string, unknown>) : row.params;
  if (!isOutboundMessageTool(name)) return null;
  const to = people(first(p, TO));
  const subject = text(p.subject);
  // An address to write to, and what only an email has: a subject, or "email" in the tool's own name.
  if (!to.length || !to.every((a) => ADDRESS.test(a)) || !(subject || /e?mail|outlook/i.test(name))) return null;
  const html = text(first(p, HTML)) || (p.is_html === true || p.isHtml === true ? text(first(p, WORDS)) : "");
  // What the recipient reads is the HTML when there is one: the plain text beside it may say something else.
  const body = html ? htmlToText(html) : text(first(p, WORDS));
  if (!body && !subject) return null;
  const from = people(first(p, FROM))[0] ?? "";
  const replyTo = people(first(p, REPLY_TO)).filter((a) => !from.includes(a));
  const scheduled = text(first(p, SCHEDULED));
  const verb = /draft/i.test(name)
    ? "draft"
    : /reply/i.test(name)
      ? "reply"
      : /forward/i.test(name)
        ? "forward"
        : "send";
  return {
    verb,
    mailbox: connection.account ?? connection.label,
    provider: connection.label,
    from,
    to,
    cc: people(first(p, CC)),
    bcc: people(first(p, BCC)),
    subject,
    body,
    original: verb === "reply" && subject ? { subject: withoutReplyPrefix(subject), from: null } : null,
    files: filesOf(p),
    ...(replyTo.length ? { replyTo } : {}),
    ...(scheduled ? { scheduledAt: scheduled } : {}),
  };
}

/** A mailbox's files: their ids are in its call (Drive files), their names in its card. */
export function mailboxFiles(row: Pick<Approval, "params">, names: readonly string[]): ReadFile[] {
  const ids = [...new Set(Array.isArray(row.params.attachments) ? row.params.attachments.map(String) : [])];
  if (ids.length === 0) return names.map((name) => ({ name, contentType: null, bytes: null, artifactId: null }));
  return ids.map((id, i) => ({
    // "file <id>" is the card's word for a file whose name it no longer had.
    name: names.length === ids.length && names[i] !== `file ${id}` ? (names[i] ?? "") : "",
    contentType: null,
    bytes: null,
    artifactId: UUID.test(id) ? id : null,
    ref: id,
  }));
}

/** What an earlier answer of the same service said of the file it calls `id`. */
export function uploadedFile(content: string, id: string): Partial<ApprovalEmailFile> | null {
  if (!content.includes(id)) return null;
  const named = (v: unknown, depth = 0): Partial<ApprovalEmailFile> | null => {
    if (depth > 6 || typeof v !== "object" || v === null) return null;
    if (!Array.isArray(v) && Object.values(v).includes(id)) {
      const f = fileOf(v);
      if (f?.name) return { name: f.name, contentType: f.contentType, bytes: f.bytes };
    }
    for (const x of Object.values(v)) {
      const found = named(x, depth + 1);
      if (found) return found;
    }
    return null;
  };
  try {
    const found = named(JSON.parse(content));
    if (found) return found;
  } catch {
    // Cut or not JSON: its own words below.
  }
  // An upload form's answer names the file in the fields to post with it. With two names in it, neither is surely its.
  const names = new Set(
    [...content.matchAll(/"(?:x-amz-meta-)?file_?name"\s*:\s*"([^"\\]{1,300})"/gi)].map((m) => m[1]),
  );
  const [name] = names.size === 1 ? names : [];
  return name ? { name } : null;
}

/** Each email's files with the names and sizes their calls didn't say, from the Drive and from the run's own uploads. */
export async function namedFiles(
  db: Executor,
  emails: readonly { row: Pick<Approval, "id" | "orgId" | "runId" | "connectionId">; files: ReadFile[] }[],
): Promise<Map<string, ApprovalEmailFile[]>> {
  const unnamed = emails.flatMap(({ row, files }) => files.flatMap((f) => (f.ref && !f.name ? [{ row, f }] : [])));
  const drive = [...new Set(unnamed.flatMap(({ f }) => f.artifactId ?? []))];
  const uploads = unnamed.filter(({ row, f }) => !f.artifactId && row.runId && row.connectionId && f.ref);
  const [titles, answers] = await Promise.all([
    drive.length
      ? db
          .select({ id: artifacts.id, orgId: artifacts.orgId, title: artifacts.title })
          .from(artifacts)
          .where(
            and(
              inArray(artifacts.orgId, [...new Set(unnamed.map(({ row }) => row.orgId))]),
              inArray(artifacts.id, drive),
            ),
          )
      : [],
    uploads.length
      ? db
          .select({
            runId: agentRunSteps.runId,
            serverId: sql<string | null>`${agentRunSteps.data}->'data'->>'serverId'`,
            content: sql<string>`${agentRunSteps.data}->>'content'`,
          })
          .from(agentRunSteps)
          .where(
            and(
              eq(agentRunSteps.kind, "tool_result"),
              or(
                ...uploads.map(({ row, f }) =>
                  and(
                    eq(agentRunSteps.runId, row.runId as string),
                    sql`strpos(${agentRunSteps.data}->>'content', ${f.ref as string}) > 0`,
                  ),
                ),
              ),
            ),
          )
          .orderBy(agentRunSteps.seq)
      : [],
  ]);
  return new Map(
    emails.map(({ row, files }) => [
      row.id,
      files.map(({ ref, ...file }) => {
        if (file.name || !ref) return file;
        const title = titles.find((a) => a.id === file.artifactId && a.orgId === row.orgId)?.title;
        if (title) return { ...file, name: title };
        // Only what that same service answered: another tool's words don't name its files.
        const said = answers
          .filter((a) => a.runId === row.runId && a.serverId === row.connectionId)
          .flatMap((a) => uploadedFile(a.content, ref) ?? []);
        // A file that isn't in this workspace's Drive opens nothing.
        const out: ApprovalEmailFile = { ...file, artifactId: null };
        for (const s of said) {
          out.name = s.name || out.name;
          out.contentType = s.contentType ?? out.contentType;
          out.bytes = s.bytes ?? out.bytes;
        }
        return out;
      }),
    ]),
  );
}
