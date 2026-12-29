import type { TFunction } from "i18next";
import type {
  AuthConfig,
  BatchInviteResult,
  InvitationEmailState,
  InvitationPreview,
  InvitationWithStatus,
  JoinApproval,
} from "../api/types";
import { daysBetween, formatShortDate, relativeTime } from "./format";
import { addressesIn } from "./text";

/**
 * Whether this server sends email (`auth-config`'s `passwordReset`), so invitations and their requests can go by
 * email. Strictly false: until `auth-config` answers, and on an older server that doesn't say, yes.
 */
export const sendsEmail = (config: Pick<AuthConfig, "passwordReset"> | undefined) => config?.passwordReset !== false;

/** An invitation email that didn't go, or hasn't after an attempt that failed: its link is handed over instead. */
export const emailNotOut = (delivery: InvitationEmailState | undefined) =>
  delivery === "failed" || delivery === "retrying";

/**
 * What to say after sending invitations, by what their emails did: `sent` for those the mail server took (or where
 * none goes out), `sending` for those still without an answer, `notSent` for those that didn't go. Null: none such.
 */
export function sendingNews(t: TFunction, invited: readonly { email: string; delivery?: InvitationEmailState }[]) {
  const went = invited.filter((r) => !r.delivery || r.delivery === "sent");
  const going = invited.filter((r) => r.delivery === "sending");
  const stuck = invited.filter((r) => emailNotOut(r.delivery));
  const of = <T extends { email: string }>(
    list: T[],
    one: (email: string) => string,
    many: (count: number) => string,
  ) => (list.length === 0 ? null : list.length === 1 ? one((list[0] as T).email) : many(list.length));
  return {
    sent: of(
      went,
      (email) => t("members.dialog.sent", { email }),
      (count) => t("members.dialog.sentMany", { count }),
    ),
    sending: of(
      going,
      (email) => t("members.invitations.sending", { email }),
      (count) => t("members.dialog.sendingMany", { count }),
    ),
    notSent: of(
      stuck,
      (email) => t("members.invitations.notSent", { email }),
      (count) => t("members.dialog.notSentMany", { count }),
    ),
  };
}

/** The server's limits on what a person types (mirrors packages/engine/src/invite-requests.ts). */
export const JOIN_NAME_MAX = 80;
export const JOIN_NOTE_MAX = 200;
export const JOIN_REASON_MAX = 300;
/** The longest note in the invitation email (the server's `INVITE_NOTE_MAX`, packages/engine/src/organizations.ts). */
export const INVITE_NOTE_MAX = 300;
/** Digits in an emailed code (the engine's `CODE_LENGTH`): asking to join (ADR 0072) and deleting (ADR 0088). */
export const CODE_LENGTH = 6;

/** A code as typed or pasted: its digits only, at most six ("123 456" and "123-456" both work). */
export const typedCode = (typed: string) => typed.replace(/\D/g, "").slice(0, CODE_LENGTH);
/** A signed-in person's open link page asks for the answer this often (ADR 0068). */
export const ANSWER_POLL_MS = 15_000;

/**
 * What approving a request tells the admin (ADR 0068): they're in, or the invitation went to their address (`sending`:
 * the mail server hasn't answered yet). Where the email didn't go (`failed`) or the server sends none, the link to hand
 * them (`joined`: they're in already, and it is the workspace), which the server returns only this once.
 */
export type ApprovalNews = { said: "joined" | "invited" | "sending" } | { send: string; failed?: true; joined?: true };

export function approvalNews(result: JoinApproval): ApprovalNews {
  const failed = emailNotOut(result.delivery) ? { failed: true as const } : {};
  if (result.outcome === "joined") {
    if (result.url && (result.emailed === false || failed.failed)) return { send: result.url, joined: true, ...failed };
    return { said: result.delivery === "sending" ? "sending" : "joined" };
  }
  if (!result.emailed || failed.failed) return { send: result.url, ...failed };
  return { said: result.delivery === "sending" ? "sending" : "invited" };
}

/** The words over a link to hand over (`members.requests.*`): why it is the approver who sends it. */
export const handOffKey = (news: { failed?: true; joined?: true }) =>
  `members.requests.${news.joined ? (news.failed ? "copyJoinedFailed" : "copyJoined") : news.failed ? "copyFailed" : "copyText"}` as const;

/** When a request came in: "Asked just now", "Asked 2 h ago", "Asked yesterday", "Asked on Oct 22". */
export function askedLabel(t: TFunction, locale: string, iso: string, now = new Date()) {
  if (now.getTime() - new Date(iso).getTime() < 60_000) return t("members.requests.askedNow");
  if (daysBetween(iso, now) > 1) return t("members.requests.askedOn", { date: formatShortDate(locale, iso) });
  return t("members.requests.asked", { ago: relativeTime(t, locale, iso, now) });
}

/** What an invitation link's page shows (ADR 0068), on the web and the phone alike. */
export type AskView =
  | { state: "form" }
  | { state: "sent" }
  /** In the workspace: `already` when they were in before their request was approved. */
  | { state: "in"; orgId: string | null; already: boolean }
  /** Approved, not in yet: the invitation to their address finishes it. */
  | { state: "approvedEmail" }
  | { state: "denied"; reason: string | null }
  | { state: "closed" };

/**
 * The state of a link's page: `sent` once the person asked here. Signed out that is the end, since the answer
 * comes by email; signed in, the preview's `you` tells the answer and wins over what this page knows. A link that
 * no longer works says only that, except to a member, who is told they're in.
 */
export function askView(preview: Pick<InvitationPreview, "closed" | "you">, sent: boolean): AskView {
  const you = preview.you;
  const status = you?.request?.status;
  if (you?.member) return { state: "in", orgId: you.orgId ?? null, already: status !== "approved" };
  if (preview.closed) return { state: "closed" };
  if (status === "denied") return { state: "denied", reason: you?.request?.reason ?? null };
  if (status === "approved") return { state: "approvedEmail" };
  if (sent || status === "pending") return { state: "sent" };
  return { state: "form" };
}

/** What a suggestion's refusal says, about the person suggested (the server's codes, ADR 0090 §7). */
export function suggestRefusal(code: string | null | undefined) {
  return code && Object.hasOwn(SUGGEST_REFUSALS, code) ? SUGGEST_REFUSALS[code] : undefined;
}

const SUGGEST_REFUSALS: Record<string, "member" | "invited" | "waiting" | "full" | "invalid" | undefined> = {
  "join.member": "member",
  "join.invited": "invited",
  "join.waiting": "waiting",
  "join.full": "full",
  "join.invalid_email": "invalid",
};

/** "agora", "há 2 h", "ontem", "em 22 out": when something happened, to follow a verb. */
export function whenWords(t: TFunction, locale: string, iso: string, now = new Date()) {
  if (daysBetween(iso, now) > 1) return t("members.when.on", { date: formatShortDate(locale, iso) });
  return relativeTime(t, locale, iso, now);
}

/** An address on Convidar pessoas: what was typed, and whether it reads as an e-mail. */
export interface InviteAddress {
  email: string;
  valid: boolean;
}

/** The new addresses in `text`, after the chips already there (the invite dialog's and the onboarding's). */
export const chipsFrom = (text: string, known: readonly InviteAddress[]): InviteAddress[] => {
  const seen = new Set(known.map((c) => c.email));
  return addressesIn(text).filter((a) => !seen.has(a.email));
};

/** What becomes of an address: goes out, needs fixing, or is left out for being in or invited already. */
export function addressState(
  address: Pick<InviteAddress, "email" | "valid">,
  members: ReadonlySet<string>,
  invited: ReadonlySet<string>,
): "ok" | "bad" | "member" | "invited" {
  if (!address.valid) return "bad";
  return members.has(address.email) ? "member" : invited.has(address.email) ? "invited" : "ok";
}

type Invitation = Pick<InvitationWithStatus, "status" | "email" | "expiresAt">;
export type DatedInvite = Pick<Invitation, "expiresAt"> & { status?: Invitation["status"] };
export const invitationExpired = (invitation: DatedInvite, now = new Date()) =>
  invitation.status === "expired" || !(Date.parse(invitation.expiresAt) > now.getTime());

/** A link can expire between rendering a button and tapping it. */
export function expiredInviteNotice(t: TFunction, locale: string, item: DatedInvite, now = new Date()) {
  if (!invitationExpired(item, now)) return null;
  if (!Number.isFinite(Date.parse(item.expiresAt))) return t("common.gone");
  return t("invite.expiredOn", { date: formatShortDate(locale, item.expiresAt) });
}

// Query results are immutable. Rebuild at the first expiry or after the clock moves backwards.
const waiting = new WeakMap<readonly Invitation[], { at: number; until: number; emails: ReadonlySet<string> }>();
export function pendingEmails(list: readonly Invitation[], now = Date.now()): ReadonlySet<string> {
  const prior = waiting.get(list);
  if (prior && prior.at <= now && now < prior.until) return prior.emails;
  const emails = new Set<string>();
  let until = Number.POSITIVE_INFINITY;
  for (const i of list) {
    if (i.status !== "pending") continue;
    const end = Date.parse(i.expiresAt);
    if (end > now) {
      emails.add(i.email.toLowerCase());
      until = Math.min(until, end);
    }
  }
  waiting.set(list, { at: now, until, emails });
  return emails;
}

/** Count the draft on submit even if the input hasn't blurred. */
export function inviteRecipients(
  chips: InviteAddress[],
  draft: string,
  members: readonly { email: string }[],
  invitations: readonly Invitation[],
  ownEmail?: string,
) {
  const known = new Set(members.map((m) => m.email.toLowerCase()));
  if (ownEmail) known.add(ownEmail.toLowerCase());
  const pending = pendingEmails(invitations);
  const stateOf = (chip: InviteAddress) => addressState(chip, known, pending);
  const all = draft.trim() ? [...chips, ...chipsFrom(draft, chips)] : chips;
  const ready: InviteAddress[] = [];
  let bad = false,
    leftOut = false;
  for (const chip of all) {
    const state = stateOf(chip);
    if (state === "ok") ready.push(chip);
    else if (state === "bad") bad = true;
    else leftOut = true;
  }
  return { all, ready, bad, leftOut, stateOf };
}

/** Only addresses to correct stay. A server rejection overrides local syntax checks. */
export function rejectedAddresses(results: readonly BatchInviteResult[]) {
  const rejected = new Set(results.filter((r) => r.status === "invalid_email").map((r) => r.email));
  const remaining = (list: readonly InviteAddress[]) =>
    list.filter((c) => !c.valid || rejected.has(c.email)).map((c) => (c.valid ? { ...c, valid: false } : c));
  return { rejected, remaining };
}
