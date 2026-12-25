import type { TFunction } from "i18next";
import type { Approval, ApprovalEmail, ApprovalEmailFile } from "../api/types";
import { formatBytes } from "./files";
import { nextLabel } from "./format";

/** What an email's request says beside its words, the same on the web and the phone: its files, and when it goes. */

/** An email that goes from one of the workspace's mailboxes, not through a connected app (which has its own mark). */
export const fromMailbox = (a: Pick<Approval, "email" | "connector">) =>
  Boolean(a.email) && (!a.connector || a.connector === "email");

/** Its files; an older server only names them. */
export const emailFiles = (email: ApprovalEmail): ApprovalEmailFile[] =>
  email.files ?? (email.attachments ?? []).map((name) => ({ name, contentType: null, bytes: null, artifactId: null }));

/** "PDF · 91 kB": the file's type by its name and its size, whichever is known. */
export function emailFileNote(locale: string, file: ApprovalEmailFile) {
  const type =
    /\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1] ?? /\/([a-z0-9]{2,5})(?:;|$)/i.exec(file.contentType ?? "")?.[1];
  return [type?.toUpperCase(), file.bytes ? formatBytes(locale, file.bytes) : ""].filter(Boolean).join(" · ");
}

/** An attachment, as the app's languages say it. */
const SAYS_FILE =
  /(?<!\p{L})(?:anex(?:o|os|a|as|ad[oa]s?|ei|amos)|attach(?:ed|ments?|ing)?|adjunt[oa]s?|pi[èe]ces? jointes?|ci-joint|allegat[oai]|anhang|anbei|bijlagen?|ekte)(?!\p{L})|za[łl][ąa]cz|вложен|прикреп|terlampir|lampiran|添付|첨부|附件/iu;

/**
 * Its words speak of an attachment and it carries none. Never a forward (the original's files go with it) nor an
 * answer with a quoted message's words in it.
 */
export function missesFile(email: ApprovalEmail) {
  if (email.verb === "forward" || emailFiles(email).length > 0) return false;
  const own = email.body.split("\n").filter((line) => !line.trimStart().startsWith(">"));
  return SAYS_FILE.test(`${email.subject}\n${own.join("\n")}`);
}

/** When it would go, in the reader's words; a service's own words ("in 1 hour") as they are. Null: at once. */
export function emailScheduled(t: TFunction, locale: string, email: ApprovalEmail) {
  if (!email.scheduledAt) return null;
  const date = /^\d{4}-\d{2}-\d{2}/.test(email.scheduledAt) ? Date.parse(email.scheduledAt) : Number.NaN;
  const when = Number.isNaN(date) ? email.scheduledAt : nextLabel(locale, new Date(date).toISOString());
  return t("approval.email.scheduled", { when });
}
