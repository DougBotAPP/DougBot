import { orgPath, pendingRequest } from "@/lib/pending-api";
import type { PhoneCallAsk, PhoneCallView } from "./logic";

export * from "./logic";

/**
 * A person asking Doug for a phone call (the owner's addition to the redesign, docs/adr/doug-0035-phone-calls.md and
 * docs/adr/doug-0056-redesign-vidro-celular.md): "Me ligue" (their own number, asked once and kept on their account) or "Ligar
 * para alguém" (a number and what the call is for). The server's routes are the web branch's; these are the shapes
 * the phone expects of them. Until a server has them, the request goes to Doug as a message in the conversation, and
 * Doug places the call with his own `phone_call` tool, under the same rules (who may ask, the approval, credits).
 */
export const askPhoneCall = (orgId: string, ask: PhoneCallAsk) =>
  pendingRequest<PhoneCallView>(`${orgPath(orgId)}/phone-calls`, { json: ask });

export const phoneCall = (orgId: string, id: string) =>
  pendingRequest<PhoneCallView>(`${orgPath(orgId)}/phone-calls/${encodeURIComponent(id)}`);

/** The person's own number for "Me ligue" (null: never given). */
export const myPhone = (orgId: string) => pendingRequest<{ number: string | null }>(`${orgPath(orgId)}/me/phone`);

export const saveMyPhone = (orgId: string, number: string) =>
  pendingRequest<{ number: string | null }>(`${orgPath(orgId)}/me/phone`, { method: "PUT", json: { number } });
