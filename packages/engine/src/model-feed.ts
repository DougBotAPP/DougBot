import { type Database, eq, schema, sql } from "@dougbot/db";
import { applyModelFeed, modelListRevision, ownModelFeed } from "@dougbot/providers";
import { openSigned, type SignedMarketplaceFeed, signBody } from "./marketplace/feed";

/**
 * The AI models' list over the internet (docs/adr/doug-0225-model-list-feed.md): DougBot's site signs the list its code
 * carries, and every other server asks for one newer than its own and uses it while it runs. The Marketplace feed's key
 * signs both; `kind: "models"` keeps one from being read as the other.
 */

/** Where the list lives on the serving server, under `/api`. */
export const MODEL_FEED_PATH = "/model-feed/v1";
/** How often a server asks: with nothing newer the answer is empty. */
export const MODEL_FEED_EVERY_MS = 5 * 60_000;
const TIMEOUT_MS = 15_000;
/** The whole answer as text; today's list is under 60 KB. */
const MAX_BYTES = 1024 * 1024;

export type ModelFeedSource = { url: string; publicKey: string; fetch?: typeof fetch };
export type ModelFeedRead = "applied" | "unchanged" | "older" | "unreachable" | "invalid";

const { instanceModelFeed: table } = schema;

/** The list this server's code carries, signed. */
export const signedModelFeed = (privateKey: string): SignedMarketplaceFeed => signBody(ownModelFeed(), privateKey);

/** Uses the list kept in the database, checked again: at boot, and when another replica read a newer one. */
export async function loadModelFeed(db: Database, publicKey: string): Promise<ModelFeedRead> {
  const [row] = await db.select({ revision: table.revision }).from(table).where(eq(table.id, 1));
  if (!row || row.revision <= modelListRevision()) return "unchanged";
  const [kept] = await db.select({ signed: table.signed }).from(table).where(eq(table.id, 1));
  return use(kept?.signed, publicKey);
}

function use(signed: unknown, publicKey: string): ModelFeedRead {
  try {
    return applyModelFeed(openSigned(signed, publicKey));
  } catch {
    return "invalid";
  }
}

async function readCappedText(res: Response, maxBytes: number): Promise<string | null> {
  const len = res.headers.get("content-length");
  if (len !== null && Number(len) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text) > maxBytes ? null : text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Asks for a newer list, uses it and keeps it. Never throws for what the site answers: the list in use stays, and the
 * outcome says why.
 */
export async function refreshModelFeed(db: Database, source: ModelFeedSource): Promise<ModelFeedRead> {
  await loadModelFeed(db, source.publicKey);
  let signed: SignedMarketplaceFeed;
  try {
    const res = await (source.fetch ?? fetch)(
      `${source.url}/api${MODEL_FEED_PATH}/models?have=${modelListRevision()}`,
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (res.status === 204) {
      await res.body?.cancel().catch(() => {});
      return "unchanged";
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return "unreachable";
    }
    const text = await readCappedText(res, MAX_BYTES);
    if (text === null) return "invalid";
    signed = JSON.parse(text);
  } catch (error) {
    return error instanceof SyntaxError ? "invalid" : "unreachable";
  }
  const outcome = use(signed, source.publicKey);
  if (outcome !== "applied") return outcome;
  const values = {
    revision: modelListRevision(),
    signed: { body: signed.body, signature: signed.signature, keyId: String(signed.keyId ?? "") },
    fetchedAt: new Date(),
  };
  await db
    .insert(table)
    .values({ id: 1, ...values })
    // Another replica may have kept a newer one meanwhile.
    .onConflictDoUpdate({ target: table.id, set: values, setWhere: sql`${table.revision} < ${values.revision}` });
  return outcome;
}
