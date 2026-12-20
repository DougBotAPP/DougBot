import { randomUUID } from "node:crypto";
import { goodId } from "./ids";

type Conversation = { server: string; orgId: string; channelId: string; agentId: string };
type Binding = Conversation & { since: number };
type Request = (
  server: string,
  method: string,
  path: string,
  body: string | null,
  beforeSend?: () => void,
) => Promise<{ status: number; body: string }>;
type Candidate = { approvalId: string; messageId: string };
type Card = {
  controlVersion?: string;
  label: string;
  machine: string;
  ref: string;
  owner: string;
  until: number;
  click?: { computer: string; app: string; button: string };
};
type Pending = Candidate & Card & { token: string };
export type ControlOutcome = { token: string; status: "sent" | "unconfirmed" };
const prefix = "Move your mouse without clicking: ";
const clickPrefix = "Click once: ";
export function controlRequest(title: string) {
  const action = title.startsWith(prefix) ? "point" : title.startsWith(clickPrefix) ? "click" : null;
  if (!action) return null;
  const label = title.slice(action === "point" ? prefix.length : clickPrefix.length);
  if (!label || label.length > 260 || /[\p{Cc}\p{Cf}]/u.test(label) || !/^.+ · .+ · .+ ".+"$/u.test(label)) return null;
  return { action, label } as const;
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && goodId(value);

function latest(body: unknown, since: number): Candidate | null {
  if (!record(body) || !Array.isArray(body.messages)) return null;
  for (const message of body.messages.slice().reverse()) {
    if (!record(message) || !record(message.meta) || !id(message.meta.approvalId) || !id(message.id)) continue;
    if (typeof message.createdAt !== "string" || !(Date.parse(message.createdAt) >= since)) continue;
    return { approvalId: message.meta.approvalId, messageId: message.id };
  }
  return null;
}

function pointCard(value: unknown, binding: Binding, candidate: Candidate): Card | null {
  if (
    !record(value) ||
    value.id !== candidate.approvalId ||
    value.messageId !== candidate.messageId ||
    value.agentId !== binding.agentId ||
    value.channelId !== binding.channelId ||
    value.tool !== "apps_act" ||
    value.scope !== "desktop:use" ||
    value.status !== "pending" ||
    value.canDecide !== true ||
    !id(value.ownerUserId) ||
    value.routineId !== null ||
    value.runAt !== null ||
    typeof value.createdAt !== "string" ||
    typeof value.expiresAt !== "string" ||
    typeof value.title !== "string" ||
    !record(value.params) ||
    Object.keys(value.params).length !== 3 ||
    (value.params.do !== "point" && value.params.do !== "click") ||
    !id(value.params.personalMachineId) ||
    typeof value.params.ref !== "string" ||
    !/^@[a-z0-9]{1,40}:e\d{1,6}$/.test(value.params.ref)
  )
    return null;
  const created = Date.parse(value.createdAt);
  const until = Math.min(Date.parse(value.expiresAt), created + 120_000);
  const request = controlRequest(value.title);
  if (
    !request ||
    request.action !== value.params.do ||
    !(created >= binding.since && created <= Date.now() && until > Date.now())
  )
    return null;
  const { label } = request;
  const card = {
    label,
    until,
    ref: value.params.ref,
    machine: value.params.personalMachineId,
    owner: value.ownerUserId,
  };
  if (value.params.do === "point") {
    const version = value.pointVersion;
    return typeof version === "string" && /^[a-f0-9]{64}$/u.test(version) ? { ...card, controlVersion: version } : card;
  }
  const [, computer, app, button] =
    /^([^·"\\]{1,48}) · ([^·"\\]{1,64}) · button "([^·"\\]{1,100})"$/u.exec(label) ?? [];
  if (!computer || !app || !button || [computer, app, button].some((part) => !part.trim() || part !== part.trim()))
    return null;
  const version = value.clickVersion;
  return {
    ...card,
    click: { computer, app, button },
    ...(typeof version === "string" && /^[a-f0-9]{64}$/u.test(version) ? { controlVersion: version } : {}),
  };
}

// Complex plans need the full approval details in the main window. Expose
// only a navigation hint, never a token the automatic path could accept.
export function needsMacReview(body: unknown, channel: string, agent: string, machine: string, since: number) {
  if (!record(body) || !record(body.cards) || !Array.isArray(body.cards.approvals) || !id(machine)) return false;
  const candidate = latest(body, since);
  if (!candidate) return false;
  return body.cards.approvals.some(
    (card: unknown) =>
      record(card) &&
      card.id === candidate.approvalId &&
      card.messageId === candidate.messageId &&
      card.agentId === agent &&
      card.channelId === channel &&
      card.scope === "desktop:use" &&
      (card.tool === "desktop_do" || card.tool === "apps_act") &&
      card.status === "pending" &&
      card.canDecide === true &&
      card.routineId === null &&
      card.runAt === null &&
      typeof card.expiresAt === "string" &&
      Date.parse(card.expiresAt) > Date.now() &&
      record(card.params) &&
      card.params.personalMachineId === machine,
  );
}

export class PointerPointReview {
  private binding: Binding | null = null;
  private pending: Pending | null = null;
  private closed: string | null = null;
  private submitted: Pending | null = null;
  private version = 0;
  private deciding = false;
  constructor(private readonly request: Request) {}

  cancelDecision() {
    this.version++;
  }

  clear() {
    this.version++;
    this.binding = null;
    this.pending = null;
    this.closed = null;
    this.submitted = null;
  }

  bind(conversation: Conversation, since: number) {
    this.clear();
    if (id(conversation.orgId) && id(conversation.channelId) && id(conversation.agentId) && Number.isFinite(since))
      this.binding = { ...conversation, since };
  }

  // The panel may predate the call, or open after the first voice card.
  pageSince(panelSince?: string) {
    if (!this.binding || !panelSince) return;
    const since = Math.min(this.binding.since, Date.parse(panelSince));
    return Number.isFinite(since) ? since : undefined;
  }

  private async lookup(binding: Binding, candidate: Candidate): Promise<unknown> {
    const path = `/api/app/organizations/${binding.orgId}/approvals/${candidate.approvalId}`;
    const response = await this.request(binding.server, "GET", path, null);
    return response.status === 200 ? JSON.parse(response.body) : null;
  }

  private async read(binding: Binding, candidate: Candidate) {
    return pointCard(await this.lookup(binding, candidate), binding, candidate);
  }

  async outcome(conversation: Conversation, body: unknown): Promise<ControlOutcome | undefined> {
    const binding = this.binding;
    const submitted = this.submitted;
    if (
      !binding ||
      !submitted ||
      binding.server !== conversation.server ||
      binding.orgId !== conversation.orgId ||
      binding.agentId !== conversation.agentId ||
      binding.channelId !== conversation.channelId ||
      !record(body)
    )
      return;
    const cards = record(body.cards) ? body.cards.approvals : undefined;
    const value = Array.isArray(cards)
      ? cards.find((card) => record(card) && card.id === submitted.approvalId)
      : await this.lookup(binding, submitted).catch(() => null);
    if (
      submitted !== this.submitted ||
      !record(value) ||
      value.id !== submitted.approvalId ||
      value.messageId !== submitted.messageId ||
      value.agentId !== binding.agentId ||
      value.channelId !== binding.channelId ||
      value.ownerUserId !== submitted.owner ||
      value.decidedByUserId !== submitted.owner ||
      value.status !== "approved" ||
      value.tool !== "apps_act" ||
      value.scope !== "desktop:use" ||
      !record(value.params) ||
      value.params.personalMachineId !== submitted.machine ||
      value.params.ref !== submitted.ref ||
      value.params.do !== (submitted.click ? "click" : "point") ||
      !record(value.result) ||
      typeof value.result.ok !== "boolean"
    )
      return;
    if (!value.result.ok || value.result.notRunAfter !== undefined)
      return { token: submitted.token, status: "unconfirmed" };
    if (typeof value.executedAt !== "string" || !Number.isFinite(Date.parse(value.executedAt))) return;
    return { token: submitted.token, status: "sent" };
  }

  async inspect(conversation: Conversation, body: unknown) {
    const binding = this.binding;
    if (
      !binding ||
      this.deciding ||
      binding.server !== conversation.server ||
      binding.orgId !== conversation.orgId ||
      binding.agentId !== conversation.agentId ||
      binding.channelId !== conversation.channelId
    )
      return;
    const version = ++this.version;
    const candidate = latest(body, Math.max(binding.since, Date.now() - 120_000));
    const cards = record(body) && record(body.cards) ? body.cards.approvals : undefined;
    const bundled =
      candidate && Array.isArray(cards)
        ? cards.find((card) => record(card) && card.id === candidate.approvalId)
        : undefined;
    const card =
      candidate &&
      candidate.approvalId !== this.closed &&
      (bundled ? pointCard(bundled, binding, candidate) : await this.read(binding, candidate).catch(() => undefined));
    if (version !== this.version) return;
    const previous = this.pending;
    this.pending = null;
    if (candidate && card === null) this.closed = candidate.approvalId;
    if (!candidate || !card) return;
    const token =
      previous &&
      previous.approvalId === candidate.approvalId &&
      previous.messageId === candidate.messageId &&
      previous.label === card.label &&
      previous.controlVersion === card.controlVersion &&
      previous.machine === card.machine &&
      previous.owner === card.owner &&
      previous.ref === card.ref &&
      !!previous.click === !!card.click &&
      previous.until === card.until
        ? previous.token
        : randomUUID();
    this.pending = { ...candidate, ...card, token };
    return {
      approvalId: candidate.approvalId,
      token,
      label: card.label,
      until: card.until,
      ...(card.click ? { click: card.click } : {}),
    };
  }

  async decide(token: string, decision: unknown, visible: () => boolean, yieldPointer?: () => void) {
    return this.resolve(token, decision, visible, "point", yieldPointer);
  }

  async decideClick(token: string, decision: unknown, visible: () => boolean, releaseFocus?: () => void) {
    return this.resolve(token, decision, visible, "click", releaseFocus);
  }

  private async resolve(
    token: string,
    decision: unknown,
    visible: () => boolean,
    action: "click" | "point",
    yieldPointer?: () => void,
  ) {
    const pending = this.pending;
    const binding = this.binding;
    if (
      !pending ||
      !!pending.click !== (action === "click") ||
      !binding ||
      pending.token !== token ||
      pending.until <= Date.now() ||
      !visible() ||
      (decision !== "approve" && decision !== "refuse")
    )
      throw new Error("point_expired");
    const version = ++this.version;
    this.pending = null;
    this.deciding = true;
    try {
      // Updated servers compare this exact action under the approval row lock.
      // Refusals and older servers still need a separate authenticated read.
      const guarded = decision === "approve" && pending.controlVersion;
      const card = guarded ? pending : await this.read(binding, pending);
      if (
        version !== this.version ||
        !visible() ||
        !card ||
        !!card.click !== !!pending.click ||
        card.label !== pending.label ||
        card.machine !== pending.machine ||
        card.owner !== pending.owner ||
        card.ref !== pending.ref ||
        card.until !== pending.until
      )
        throw new Error("point_expired");
      const route = guarded ? `approve-${action}` : decision;
      const path = `/api/app/organizations/${binding.orgId}/approvals/${pending.approvalId}/${route}`;
      this.closed = pending.approvalId;
      if (decision === "approve") yieldPointer?.();
      const payload = guarded ? JSON.stringify({ [`${action}Version`]: guarded }) : "{}";
      const result = await this.request(binding.server, "POST", path, payload, () => {
        if (version !== this.version || pending.until <= Date.now() || !visible()) throw new Error("point_expired");
      });
      if (result.status !== 200) throw new Error("point_unconfirmed");
      if (version === this.version) this.submitted = decision === "approve" ? pending : null;
    } finally {
      this.deciding = false;
    }
  }
}
