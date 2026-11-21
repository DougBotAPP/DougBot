import { orgPath, pendingRequest, routeMissing } from "@/lib/pending-api";
import { readValue, STORED, writeValue } from "@/lib/storage";
import {
  fromServer,
  localOf,
  localSessions,
  reopenOnServer,
  type SessionsView,
  withLocal,
  withLocalStart,
} from "./sessions-logic";

export * from "./sessions-logic";

/**
 * Nova sessão's calls (docs/adr/doug-0056-redesign-vidro-celular.md): the server's sessions where it has them, else the phone's
 * own boundaries per conversation (`sessions-logic.ts`).
 */
const base = (orgId: string, channelId: string) =>
  `${orgPath(orgId)}/channels/${encodeURIComponent(channelId)}/sessions`;

async function readLocal(orgId: string, channelId: string) {
  const raw = await readValue(STORED.chatSessions);
  return { raw, local: localOf(raw, orgId, channelId) };
}

export async function fetchSessions(orgId: string, channelId: string): Promise<SessionsView> {
  try {
    const res = await pendingRequest<{ sessions: Parameters<typeof fromServer>[0] }>(base(orgId, channelId));
    return { sessions: fromServer(res.sessions ?? []), local: false };
  } catch (e) {
    if (!routeMissing(e)) throw e;
    return { sessions: localSessions((await readLocal(orgId, channelId)).local), local: true };
  }
}

/** The pencil: a fresh session from now. */
export async function startSession(orgId: string, channelId: string, now = new Date()): Promise<void> {
  try {
    await pendingRequest<{ session: { id: string; startedAt: string } }>(base(orgId, channelId), {
      method: "POST",
      json: {},
    });
  } catch (e) {
    if (!routeMissing(e)) throw e;
    const { raw, local } = await readLocal(orgId, channelId);
    await writeValue(STORED.chatSessions, withLocal(raw, orgId, channelId, withLocalStart(local, now)));
  }
}

/**
 * "Sessões anteriores": back to an earlier session, to continue it. The server's sessions go back on the server only
 * (`PUT …/sessions/current`, or `POST …/sessions/{id}/reopen` on a server from before it); the phone's own boundaries
 * (a server with no sessions at all) stay on the phone.
 */
export async function reopenSession(orgId: string, channelId: string, id: string, local: boolean): Promise<void> {
  if (!local) return reopenOnServer(pendingRequest, routeMissing, base(orgId, channelId), id);
  const { raw, local: kept } = await readLocal(orgId, channelId);
  await writeValue(STORED.chatSessions, withLocal(raw, orgId, channelId, { ...kept, current: id }));
}
