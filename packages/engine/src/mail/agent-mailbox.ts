/**
 * An agent's own mailbox (docs/adr/doug-0134-agent-mailbox.md): `<name>@AGENT_MAIL_DOMAIN`, a `mail_accounts` row with
 * `via = agentmail` and `agent_id`, so the agent reads and answers it with the same `mail_<slug>_*` tools, rules and
 * approvals as any mailbox (ADR 0038). Mail arrives through the Cloudflare Email Worker's signed requests
 * (`receiveAgentMail`) and is kept here (`agent_mail_messages`, the raw source in the platform's blob store); every
 * message is handed to the routines watching the mailbox, so the agent knows it arrived (`ingestMail`). Replies go out
 * through the server's email sender, as the mailbox's address.
 */
import {
  type BlobStore,
  type EmailSender,
  forwardBody,
  forwardSubject,
  inboundAttachment,
  type MailAdapters,
  type MailAddress,
  type MailConnector,
  MailError,
  type MailFolder,
  type MailMessage,
  type MailProvider,
  type MailQuery,
  type MailSummary,
  type OutgoingMail,
  parseInboundMail,
  replyHeaders,
  replySubject,
  verifyAgentMail,
} from "@dougbot/adapters";
import { and, type Database, desc, eq, gte, ilike, isNull, lt, or, schema, sql } from "@dougbot/db";
import { requireAgentManager } from "../agents";
import { recordAudit } from "../audit";
import { caches } from "../cache";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { createRoutine, deleteRoutine, type RoutineDeps } from "../routines";
import type { MailDeps } from "./accounts";
import { ingestMail } from "./inbound";
import { DEFAULT_MAIL_POLICY, setAgentMail } from "./policies";

const { mailAccounts, agentMailMessages, mailWatches, routines, agents, agentScopes } = schema;

export const AGENT_MAIL_VIA = "agentmail";

/** The folders of an agent's mailbox, by the ids the tools take (`INBOX` reads as `inbox`). */
const FOLDERS: MailFolder[] = [
  { id: "inbox", name: "Inbox", role: "inbox" },
  { id: "sent", name: "Sent", role: "sent" },
  { id: "drafts", name: "Drafts", role: "drafts" },
  { id: "archive", name: "Archive", role: "archive" },
  { id: "trash", name: "Trash", role: "trash" },
];
const FOLDER_IDS = new Set(FOLDERS.map((f) => f.id));

function folderOf(input: string | undefined): string {
  const id = (input ?? "inbox").trim().toLowerCase();
  if (!FOLDER_IDS.has(id)) throw new MailError(`No folder "${input}" here: ${[...FOLDER_IDS].join(", ")}`, false);
  return id;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type MessageRow = typeof agentMailMessages.$inferSelect;

function summaryOf(row: MessageRow): MailSummary {
  return {
    id: row.id,
    folder: row.folder,
    from: row.fromAddress
      ? row.fromName
        ? { name: row.fromName, address: row.fromAddress }
        : { address: row.fromAddress }
      : null,
    to: row.to,
    cc: row.cc,
    subject: row.subject,
    date: row.sentAt.toISOString(),
    snippet: row.snippet,
    unread: row.unread,
    flagged: row.flagged,
    hasAttachments: row.attachments.length > 0,
  };
}

function messageOf(row: MessageRow, address: string): MailMessage {
  return {
    ...summaryOf(row),
    text: row.text,
    replyTo: row.replyTo,
    deliveredTo: [address],
    ...(row.messageIdHeader ? { messageIdHeader: row.messageIdHeader } : {}),
    ...(row.references.length ? { references: row.references } : {}),
    attachments: row.attachments.map((a) => ({
      id: String(a.index),
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
    })),
  };
}

/** What the routine's run reads of a message: its text, then its attachments' names. */
function forwardedText(row: MessageRow) {
  const files = row.attachments.map((a) => a.filename).join(", ");
  return [row.text.slice(0, 1500), files ? `Attachments: ${files}` : ""].filter(Boolean).join(" · ");
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Plain text as simple HTML: paragraphs and line breaks, nothing else. */
const textHtml = (text: string) =>
  `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5">${text
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("")}</div>`;

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Where a received message's raw source is kept in the platform's store (under the workspace's prefix). */
export const agentMailRawKey = (orgId: string, accountId: string, messageId: string) =>
  `orgs/${orgId}/agent-mail/${accountId}/${messageId}.eml`;

export interface AgentMailAdapterDeps {
  db: Database;
  /** The platform's blob store: raw sources. */
  blobs: BlobStore;
  /** The server's email sender: replies and new mail, as the mailbox's address. */
  email: EmailSender;
  domain: string;
  secret: string;
}

/** `MailAdapters.agentMail`: on with a domain and a secret. */
export function createAgentMailAdapter(deps: AgentMailAdapterDeps): NonNullable<MailAdapters["agentMail"]> {
  return {
    domain: deps.domain,
    secret: deps.secret,
    sends: deps.email.delivers,
    blobs: deps.blobs,
    connector: createAgentMailConnector(deps),
  };
}

/** Each mailbox opened from the database: no connection to hold. */
export function createAgentMailConnector(deps: Omit<AgentMailAdapterDeps, "secret">): MailConnector {
  const { db } = deps;
  return {
    async open(account) {
      const accountId = account.id;
      const one = async (id: string) => {
        if (!UUID.test(id)) throw new MailError("Message not found", false);
        const [row] = await db
          .select()
          .from(agentMailMessages)
          .where(and(eq(agentMailMessages.id, id), eq(agentMailMessages.accountId, accountId)));
        if (!row) throw new MailError("Message not found", false);
        return row;
      };
      const setFolder = async (id: string, folder: string) => {
        await one(id);
        await db.update(agentMailMessages).set({ folder }).where(eq(agentMailMessages.id, id));
      };
      const [label] = await db
        .select({ label: mailAccounts.label })
        .from(mailAccounts)
        .where(eq(mailAccounts.id, accountId));
      const fromLine = label?.label
        ? `"${label.label.replace(/["\\\r\n]/g, "")}" <${account.address}>`
        : account.address;

      const keep = async (mail: OutgoingMail, folder: "sent" | "drafts", extra: Partial<MessageRow> = {}) => {
        const id = Bun.randomUUIDv7();
        const now = new Date();
        const to = (list: string[]) => list.map((address): MailAddress => ({ address: address.toLowerCase() }));
        await db.insert(agentMailMessages).values({
          id,
          orgId: account.orgId,
          accountId,
          deliveryId: `${folder}-${id}`,
          folder,
          fromAddress: account.address,
          fromName: label?.label || null,
          to: to(mail.to),
          cc: to(mail.cc),
          subject: mail.subject,
          sentAt: now,
          text: mail.text,
          snippet: mail.text.replace(/\s+/g, " ").trim().slice(0, 200),
          unread: false,
          receivedAt: now,
          ...extra,
        });
        return id;
      };

      const provider: MailProvider = {
        async listFolders() {
          return FOLDERS;
        },
        async search(query: MailQuery) {
          const folder = folderOf(query.folder);
          const limit = Math.min(Math.max(query.limit ?? 20, 1), 50);
          const where = [eq(agentMailMessages.accountId, accountId), eq(agentMailMessages.folder, folder)];
          if (query.from) {
            const f = query.from.trim().toLowerCase();
            where.push(
              f.startsWith("@")
                ? ilike(agentMailMessages.fromAddress, `%${f.replace(/[\\%_]/g, "")}`)
                : ilike(agentMailMessages.fromAddress, like(f)),
            );
          }
          if (query.to) where.push(sql`${agentMailMessages.to}::text ilike ${like(query.to.trim().toLowerCase())}`);
          if (query.subject) where.push(ilike(agentMailMessages.subject, like(query.subject.trim())));
          if (query.text) {
            const t = like(query.text.trim());
            const either = or(ilike(agentMailMessages.subject, t), ilike(agentMailMessages.text, t));
            if (either) where.push(either);
          }
          if (query.since && !Number.isNaN(Date.parse(query.since)))
            where.push(gte(agentMailMessages.sentAt, new Date(query.since)));
          if (query.before && !Number.isNaN(Date.parse(query.before)))
            where.push(lt(agentMailMessages.sentAt, new Date(query.before)));
          if (query.unreadOnly) where.push(eq(agentMailMessages.unread, true));
          const rows = await db
            .select()
            .from(agentMailMessages)
            .where(and(...where))
            .orderBy(desc(agentMailMessages.receivedAt), desc(agentMailMessages.id))
            .limit(limit);
          return rows.map(summaryOf);
        },
        async read(id) {
          return messageOf(await one(id), account.address);
        },
        async attachment(messageId, attachmentId) {
          const row = await one(messageId);
          const index = Number(attachmentId);
          if (!row.rawKey || !Number.isInteger(index)) throw new MailError("Attachment not found", false);
          const raw = await deps.blobs.get(row.rawKey);
          const file = raw ? await inboundAttachment(raw.body, index) : null;
          if (!file) throw new MailError("Attachment not found", false);
          return file;
        },
        async createDraft(mail) {
          return { id: await keep(mail, "drafts") };
        },
        async send(mail) {
          if (!deps.email.delivers)
            throw new MailError(
              "This server can't send email yet: a person sets MILLIONSEND_API_KEY or SMTP_URL, allowed to send as the agents' mail domain",
              false,
            );
          let subject = mail.subject;
          let text = mail.text;
          let headers: Record<string, string> | undefined;
          let attachments: { filename: string; contentType: string; content: Uint8Array }[] | undefined;
          if (mail.inReplyTo) {
            const original = await one(mail.inReplyTo);
            subject = replySubject(mail.subject, original.subject);
            const thread = replyHeaders({
              messageIdHeader: original.messageIdHeader ?? undefined,
              references: original.references,
            });
            headers = {
              ...(thread.inReplyTo ? { "In-Reply-To": thread.inReplyTo } : {}),
              ...(thread.references?.length ? { References: thread.references.join(" ") } : {}),
            };
          }
          if (mail.forwardOf) {
            const original = await one(mail.forwardOf);
            subject = forwardSubject(mail.subject, original.subject);
            text = forwardBody(mail.text, messageOf(original, account.address));
            if (original.rawKey && original.attachments.length > 0) {
              const raw = await deps.blobs.get(original.rawKey);
              if (raw) {
                attachments = [];
                for (const a of original.attachments) {
                  const file = await inboundAttachment(raw.body, a.index);
                  if (file)
                    attachments.push({ filename: file.filename, contentType: file.contentType, content: file.data });
                }
              }
            }
          }
          const id = Bun.randomUUIDv7();
          const sent = await deps.email.send({
            from: fromLine,
            to: mail.to,
            ...(mail.cc.length ? { cc: mail.cc } : {}),
            ...(mail.bcc.length ? { bcc: mail.bcc } : {}),
            subject,
            text,
            html: textHtml(text),
            idempotencyKey: `agent-mail:${id}`,
            ...(headers && Object.keys(headers).length ? { headers } : {}),
            ...(attachments?.length ? { attachments } : {}),
          });
          await keep({ ...mail, subject, text }, "sent", { id, deliveryId: `sent-${id}` });
          return { id: sent.id };
        },
        async move(id, folder) {
          await setFolder(id, folderOf(folder));
        },
        async setFlags(id, flags) {
          await one(id);
          await db
            .update(agentMailMessages)
            .set({
              ...(flags.read !== undefined ? { unread: !flags.read } : {}),
              ...(flags.flagged !== undefined ? { flagged: flags.flagged } : {}),
            })
            .where(eq(agentMailMessages.id, id));
        },
        async archive(id) {
          await setFolder(id, "archive");
        },
        async trash(id) {
          await setFolder(id, "trash");
        },
        async close() {},
      };
      return provider;
    },
  };
}

// ── Arriving mail ───────────────────────────────────────────────────────────

export type AgentMailReceipt =
  /** Kept, and handed to `fired` routines. */
  | { outcome: "stored"; messageId: string; fired: number }
  /** The same delivery again: kept already. */
  | { outcome: "duplicate"; messageId: string; fired: 0 }
  /** No mailbox has this address (the Worker bounces it). */
  | { outcome: "unknown"; fired: 0 };

/**
 * `POST /api/webhooks/agent-mail`: one message from the Email Worker. The signature is checked first
 * (`AgentMailSignatureError`); then it is kept once per delivery, and every routine watching the mailbox is handed it,
 * which is how the agent learns a message arrived (a burst joins one run, `ingestMail`).
 */
export async function receiveAgentMail(
  deps: { db: Database; mail?: MailAdapters | null; now?: () => Date },
  headers: Headers,
  body: Uint8Array,
): Promise<AgentMailReceipt> {
  const agentMail = deps.mail?.agentMail;
  if (!agentMail) throw new NotFoundError("Agent mailboxes are off");
  const now = deps.now?.() ?? new Date();
  const { delivery, to } = verifyAgentMail(agentMail.secret, headers, body, now);
  const { db } = deps;
  const [account] = await db
    .select()
    .from(mailAccounts)
    .where(
      and(
        eq(mailAccounts.via, AGENT_MAIL_VIA),
        eq(mailAccounts.address, to),
        isNull(mailAccounts.revokedAt),
        eq(mailAccounts.status, "active"),
      ),
    );
  if (!account) return { outcome: "unknown", fired: 0 };
  const [already] = await db
    .select({ id: agentMailMessages.id })
    .from(agentMailMessages)
    .where(and(eq(agentMailMessages.accountId, account.id), eq(agentMailMessages.deliveryId, delivery)));
  if (already) return { outcome: "duplicate", messageId: already.id, fired: 0 };
  const parsed = await parseInboundMail(body, now);
  const id = Bun.randomUUIDv7();
  const rawKey = agentMailRawKey(account.orgId, account.id, id);
  await agentMail.blobs.put(rawKey, body, { contentType: "message/rfc822" });
  const [row] = await db
    .insert(agentMailMessages)
    .values({
      id,
      orgId: account.orgId,
      accountId: account.id,
      deliveryId: delivery,
      folder: "inbox",
      fromAddress: parsed.from?.address ?? null,
      fromName: parsed.from?.name ?? null,
      to: parsed.to,
      cc: parsed.cc,
      replyTo: parsed.replyTo,
      subject: parsed.subject,
      sentAt: new Date(parsed.date),
      text: parsed.text,
      snippet: parsed.snippet,
      messageIdHeader: parsed.messageIdHeader,
      references: parsed.references,
      attachments: parsed.attachments,
      rawKey,
      size: body.byteLength,
      receivedAt: now,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) {
    // Another replica took the same delivery between the read and the write.
    await agentMail.blobs.delete(rawKey).catch(() => {});
    const [other] = await db
      .select({ id: agentMailMessages.id })
      .from(agentMailMessages)
      .where(and(eq(agentMailMessages.accountId, account.id), eq(agentMailMessages.deliveryId, delivery)));
    return { outcome: "duplicate", messageId: other?.id ?? "", fired: 0 };
  }
  const watches = await db
    .select({ id: mailWatches.id })
    .from(mailWatches)
    .innerJoin(routines, eq(routines.id, mailWatches.routineId))
    .where(
      and(
        eq(mailWatches.accountId, account.id),
        // A routine made in the chat names the inbox `INBOX`, as on IMAP.
        sql`lower(${mailWatches.folder}) = 'inbox'`,
        eq(routines.active, true),
        isNull(routines.deletedAt),
      ),
    );
  let fired = 0;
  // The message itself goes with the news that it arrived: its text and its attachments' names.
  const forwarded = { ...summaryOf(row), snippet: forwardedText(row) };
  for (const w of watches) if ((await ingestMail({ db, now: () => now }, w.id, [forwarded])).fired) fired++;
  return { outcome: "stored", messageId: row.id, fired };
}

// ── The agent's mailbox, for people ─────────────────────────────────────────

/** Local parts nobody takes: the ones mail systems keep for themselves. */
const RESERVED = new Set([
  "abuse",
  "admin",
  "administrator",
  "hostmaster",
  "mailer-daemon",
  "no-reply",
  "noreply",
  "postmaster",
  "root",
  "security",
  "webmaster",
]);

/** A local part as kept: lowercase letters, digits, dots, hyphens and underscores, 1 to 64, no dot at either end. */
export function agentMailLocalPart(input: string): string | null {
  const local = input.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(local) || local.includes("..")) return null;
  return RESERVED.has(local) ? null : local;
}

export interface AgentMailboxView {
  /** Whether this server gives agents mailboxes (`AGENT_MAIL_DOMAIN`). */
  available: boolean;
  domain: string | null;
  /** Whether replies can go out (the server's email sender delivers). */
  sends: boolean;
  /** A free address to offer when there is no mailbox yet. */
  suggested: string | null;
  mailbox: {
    accountId: string;
    address: string;
    unread: number;
    /** The routine that wakes the agent on each message; null when there is none (deleted, or never made). */
    routine: { id: string; active: boolean } | null;
  } | null;
}

type ManageDeps = MailDeps & { routines: RoutineDeps };

async function mailboxRow(db: Database, orgId: string, agentId: string) {
  const [row] = await db
    .select()
    .from(mailAccounts)
    .where(
      and(
        eq(mailAccounts.orgId, orgId),
        eq(mailAccounts.agentId, agentId),
        eq(mailAccounts.via, AGENT_MAIL_VIA),
        isNull(mailAccounts.revokedAt),
      ),
    );
  return row ?? null;
}

async function addressFree(db: Database, address: string) {
  const [taken] = await db
    .select({ id: mailAccounts.id })
    .from(mailAccounts)
    .where(
      and(eq(mailAccounts.via, AGENT_MAIL_VIA), eq(mailAccounts.address, address), isNull(mailAccounts.revokedAt)),
    );
  return !taken;
}

/** The agent's handle, else with the workspace's mark, else numbered: the first one free on this server. */
async function suggestAddress(db: Database, domain: string, orgId: string, handle: string) {
  const base = agentMailLocalPart(handle.replace(/[^a-z0-9._-]/gi, "")) ?? "agent";
  const mark = orgId.replace(/-/g, "").slice(0, 4);
  const candidates = [base, `${base}-${mark}`, ...Array.from({ length: 8 }, (_, i) => `${base}-${mark}${i + 2}`)];
  for (const local of candidates) if (await addressFree(db, `${local}@${domain}`)) return `${local}@${domain}`;
  return `${base}-${Bun.randomUUIDv7().slice(-8)}@${domain}`;
}

async function routineOf(db: Database, accountId: string, agentId: string) {
  const [r] = await db
    .select({ id: routines.id, active: routines.active })
    .from(mailWatches)
    .innerJoin(routines, eq(routines.id, mailWatches.routineId))
    .where(and(eq(mailWatches.accountId, accountId), eq(routines.agentId, agentId), isNull(routines.deletedAt)))
    .orderBy(routines.createdAt)
    .limit(1);
  return r ?? null;
}

function agentMailOf(deps: Pick<MailDeps, "mail">) {
  return deps.mail?.agentMail ?? null;
}

/** The agent's mailbox, or what it would be: for who manages the agent. */
export async function agentMailboxView(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
): Promise<AgentMailboxView> {
  const { agent } = await requireAgentManager(deps.db, actorId, orgId, agentId);
  const on = agentMailOf(deps);
  const row = await mailboxRow(deps.db, orgId, agentId);
  if (!on) return { available: false, domain: null, sends: false, suggested: null, mailbox: null };
  if (!row) {
    const [a] = await deps.db.select({ handle: agents.handle }).from(agents).where(eq(agents.id, agent.id));
    return {
      available: true,
      domain: on.domain,
      sends: on.sends,
      suggested: await suggestAddress(deps.db, on.domain, orgId, a?.handle ?? "agent"),
      mailbox: null,
    };
  }
  const [count] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(agentMailMessages)
    .where(
      and(
        eq(agentMailMessages.accountId, row.id),
        eq(agentMailMessages.folder, "inbox"),
        eq(agentMailMessages.unread, true),
      ),
    );
  return {
    available: true,
    domain: on.domain,
    sends: on.sends,
    suggested: null,
    mailbox: {
      accountId: row.id,
      address: row.address,
      unread: count?.n ?? 0,
      routine: await routineOf(deps.db, row.id, agentId),
    },
  };
}

/** What the routine made with a mailbox asks, in the creator's words when the app sends them. */
export interface AgentMailRoutineText {
  name?: string;
  prompt?: string;
}

const ROUTINE_NAME = "New email";
const ROUTINE_PROMPT =
  "An email arrived in your mailbox. Read it, handle what is yours to handle, and tell the people who need to know. Ask before you reply to anyone outside the team.";

async function makeRoutine(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  accountId: string,
  text: AgentMailRoutineText,
) {
  return createRoutine(deps.routines, actorId, orgId, {
    agentId,
    name: text.name?.trim().slice(0, 120) || ROUTINE_NAME,
    prompt: text.prompt?.trim().slice(0, 10_000) || ROUTINE_PROMPT,
    target: { type: "dm" },
    trigger: { type: "email", accountId, folder: "inbox" },
  });
}

/**
 * Gives the agent its own address (`local` or the suggested one), lets it read, draft, organize and send there (a send
 * asks a person, as in any mailbox), and makes the routine that wakes it on each message. Who manages the agent.
 */
export async function createAgentMailbox(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  input: { local?: string | null; routine?: AgentMailRoutineText } = {},
): Promise<AgentMailboxView> {
  const { agent } = await requireAgentManager(deps.db, actorId, orgId, agentId);
  const on = agentMailOf(deps);
  if (!on) throw new NotFoundError("Agent mailboxes are off on this server", "agent_mail.off");
  if (await mailboxRow(deps.db, orgId, agentId))
    throw new ConflictError("This agent has a mailbox already", "agent_mail.exists");
  const [a] = await deps.db
    .select({ handle: agents.handle, name: agents.name })
    .from(agents)
    .where(eq(agents.id, agent.id));
  let address: string;
  if (input.local?.trim()) {
    const local = agentMailLocalPart(input.local);
    if (!local)
      throw new ValidationError(
        "Use letters, numbers, dots, hyphens or underscores (up to 64)",
        "agent_mail.invalid_address",
      );
    address = `${local}@${on.domain}`;
    if (!(await addressFree(deps.db, address)))
      throw new ConflictError("That address is taken", "agent_mail.address_taken", { address });
  } else {
    address = await suggestAddress(deps.db, on.domain, orgId, a?.handle ?? "agent");
  }
  let accountId: string;
  try {
    const [row] = await deps.db
      .insert(mailAccounts)
      .values({
        orgId,
        provider: AGENT_MAIL_VIA,
        via: AGENT_MAIL_VIA,
        address,
        label: a?.name ?? "",
        status: "active",
        agentId,
        createdByUserId: actorId,
      })
      .returning({ id: mailAccounts.id });
    if (!row) throw new Error("mailbox insert returned nothing");
    accountId = row.id;
  } catch (error) {
    // The address or the agent's one mailbox, taken by a request at the same moment.
    if (String((error as { code?: string }).code ?? error).includes("23505"))
      throw new ConflictError("That address is taken", "agent_mail.address_taken", { address });
    throw error;
  }
  await setAgentMail(deps.db, actorId, orgId, agentId, accountId, {
    level: "read_write",
    canDelete: false,
    policy: { ...DEFAULT_MAIL_POLICY },
  });
  await recordAudit(deps.db, {
    orgId,
    actor: { type: "person", id: actorId },
    action: "mail.account_connected",
    target: { type: "agent", id: agentId },
    details: { via: AGENT_MAIL_VIA, address },
  });
  // The mailbox stands even when the routine can't be made (the agent's routine cap): the app offers it again.
  await makeRoutine(deps, actorId, orgId, agentId, accountId, input.routine ?? {}).catch(() => null);
  return agentMailboxView(deps, actorId, orgId, agentId);
}

/** The routine that wakes the agent on each message, made again (it was deleted, or couldn't be made). */
export async function restoreAgentMailRoutine(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  text: AgentMailRoutineText = {},
): Promise<AgentMailboxView> {
  await requireAgentManager(deps.db, actorId, orgId, agentId);
  const row = await mailboxRow(deps.db, orgId, agentId);
  if (!row) throw new NotFoundError("This agent has no mailbox", "agent_mail.none");
  if (!(await routineOf(deps.db, row.id, agentId))) await makeRoutine(deps, actorId, orgId, agentId, row.id, text);
  return agentMailboxView(deps, actorId, orgId, agentId);
}

/** Takes the agent's mailbox away: its routines, its access and its messages go; the address is free again. */
export async function removeAgentMailbox(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
): Promise<void> {
  await requireAgentManager(deps.db, actorId, orgId, agentId);
  const row = await mailboxRow(deps.db, orgId, agentId);
  if (!row) return;
  const watching = await deps.db
    .select({ id: mailWatches.routineId })
    .from(mailWatches)
    .where(eq(mailWatches.accountId, row.id));
  for (const w of watching) await deleteRoutine(deps.routines, actorId, orgId, w.id).catch(() => {});
  const kept = await deps.db
    .select({ key: agentMailMessages.rawKey })
    .from(agentMailMessages)
    .where(eq(agentMailMessages.accountId, row.id));
  const blobs = agentMailOf(deps)?.blobs;
  await deps.db.transaction(async (tx) => {
    await tx.delete(agentMailMessages).where(eq(agentMailMessages.accountId, row.id));
    await tx.delete(agentScopes).where(and(eq(agentScopes.orgId, orgId), eq(agentScopes.connectionId, row.id)));
    await tx
      .update(mailAccounts)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(mailAccounts.id, row.id));
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "mail.account_disconnected",
      target: { type: "agent", id: agentId },
      details: { via: AGENT_MAIL_VIA, address: row.address },
    });
  });
  caches.scopes.delete(`${orgId}:${agentId}`);
  if (blobs) for (const k of kept) if (k.key) await blobs.delete(k.key).catch(() => {});
}

/** One message as the app shows it. */
export interface AgentMailItem {
  id: string;
  folder: string;
  from: MailAddress | null;
  to: MailAddress[];
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
  attachments: { index: number; filename: string; contentType: string; size: number }[];
}

const itemOf = (row: MessageRow): AgentMailItem => ({
  id: row.id,
  folder: row.folder,
  from: summaryOf(row).from,
  to: row.to,
  subject: row.subject,
  date: row.sentAt.toISOString(),
  snippet: row.snippet,
  unread: row.unread,
  attachments: row.attachments,
});

async function managedMailbox(deps: ManageDeps, actorId: string, orgId: string, agentId: string) {
  await requireAgentManager(deps.db, actorId, orgId, agentId);
  const row = await mailboxRow(deps.db, orgId, agentId);
  if (!row) throw new NotFoundError("This agent has no mailbox", "agent_mail.none");
  return row;
}

/** The mailbox's newest messages in a folder, for who manages the agent. `q` looks in the sender, subject and text. */
export async function listAgentMail(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  input: { folder?: string; q?: string; limit?: number } = {},
): Promise<AgentMailItem[]> {
  const row = await managedMailbox(deps, actorId, orgId, agentId);
  const folder = (input.folder ?? "inbox").toLowerCase();
  if (!FOLDER_IDS.has(folder)) throw new ValidationError("Unknown folder", "agent_mail.folder");
  const where = [eq(agentMailMessages.accountId, row.id), eq(agentMailMessages.folder, folder)];
  const q = input.q?.trim().slice(0, 200);
  if (q) {
    const t = like(q);
    const any = or(
      ilike(agentMailMessages.subject, t),
      ilike(agentMailMessages.text, t),
      ilike(agentMailMessages.fromAddress, t),
      ilike(agentMailMessages.fromName, t),
    );
    if (any) where.push(any);
  }
  const rows = await deps.db
    .select()
    .from(agentMailMessages)
    .where(and(...where))
    .orderBy(desc(agentMailMessages.receivedAt), desc(agentMailMessages.id))
    .limit(Math.min(Math.max(input.limit ?? 50, 1), 200));
  return rows.map(itemOf);
}

/** One message with its text; opening it marks it read. */
export async function readAgentMail(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  messageId: string,
): Promise<AgentMailItem & { text: string; cc: MailAddress[]; replyTo: MailAddress[] }> {
  const box = await managedMailbox(deps, actorId, orgId, agentId);
  if (!UUID.test(messageId)) throw new NotFoundError("Message not found", "agent_mail.message_not_found");
  const [row] = await deps.db
    .update(agentMailMessages)
    .set({ unread: false })
    .where(and(eq(agentMailMessages.id, messageId), eq(agentMailMessages.accountId, box.id)))
    .returning();
  if (!row) throw new NotFoundError("Message not found", "agent_mail.message_not_found");
  return { ...itemOf(row), text: row.text, cc: row.cc, replyTo: row.replyTo };
}

/** One attachment's bytes, for who manages the agent. */
export async function agentMailAttachment(
  deps: ManageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  messageId: string,
  index: number,
) {
  const box = await managedMailbox(deps, actorId, orgId, agentId);
  const blobs = agentMailOf(deps)?.blobs;
  if (!UUID.test(messageId) || !blobs)
    throw new NotFoundError("Attachment not found", "agent_mail.attachment_not_found");
  const [row] = await deps.db
    .select()
    .from(agentMailMessages)
    .where(and(eq(agentMailMessages.id, messageId), eq(agentMailMessages.accountId, box.id)));
  const raw = row?.rawKey ? await blobs.get(row.rawKey) : null;
  const file = raw ? await inboundAttachment(raw.body, index) : null;
  if (!file) throw new NotFoundError("Attachment not found", "agent_mail.attachment_not_found");
  return file;
}

/** Whether a mailbox row is an agent's own (the people's mailbox lists leave them out). */
export const isAgentMailbox = (row: { via: string }) => row.via === AGENT_MAIL_VIA;
