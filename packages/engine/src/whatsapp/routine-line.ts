import { type Database, eq, schema } from "@dougbot/db";
import { fedByRoutine, runAuthorityById } from "../authority";
import { WHATSAPP_NOT_SENT, whatsappNumbersFor } from "./tools";

const MENTIONS_WHATSAPP = /whats\s?app|\bzap\b/i;

/**
 * What a routine's run, or one its work woke, reads when its job speaks of WhatsApp
 * (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-12-23): which number it sends from and that a person approves,
 * or that it can't send and says so, instead of finding out half way and trying another way. `text`: what the run was
 * given to do. Null for any other run, or when WhatsApp isn't in it.
 */
export async function whatsappRoutineLine(
  db: Database,
  run: { id: string; orgId: string; agentId: string },
  text: string,
): Promise<string | null> {
  if (!MENTIONS_WHATSAPP.test(text) || !fedByRoutine(await runAuthorityById(db, run.orgId, run.id))) return null;
  const seen = await whatsappNumbersFor({ db, orgId: run.orgId, agentId: run.agentId, runId: run.id });
  const ready = seen.filter((n) => n.status === "connected");
  const named = (numbers: typeof seen) => numbers.map((n) => `"${n.label}"`).join(", ");
  const head = "# WhatsApp in this work";
  if (ready.length > 0) {
    return `${head}\nYou send with whatsapp_send, from ${named(ready)}. Each send opens a card a person approves, even if you never ask for anything else, until they choose "Sempre nesta tarefa que se repete" ("Always in this recurring task") on it: call it with the message ready and your reason.`;
  }
  let hasAny = false;
  if (seen.length === 0) {
    const { whatsappAccounts } = schema;
    const [anyAccount] = await db
      .select({ id: whatsappAccounts.id })
      .from(whatsappAccounts)
      .where(eq(whatsappAccounts.orgId, run.orgId))
      .limit(1);
    hasAny = Boolean(anyAccount);
  }
  const why =
    seen.length > 0
      ? `${named(seen)} isn't connected now: someone reconnects it on the app's WhatsApp page.`
      : hasAny
        ? "The workspace has WhatsApp numbers connected, but none is yours nor of this routine's creator: someone who manages the number makes you its agent, or adds the creator to its people, on the app's WhatsApp page."
        : "The workspace has no WhatsApp number: someone connects one on the app's WhatsApp page.";
  return `${head}\nYou can't send on WhatsApp in this run. ${why} ${WHATSAPP_NOT_SENT}`;
}
