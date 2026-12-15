/**
 * `doug.state` in a published app: kept in this browser, for this person and this app. It is a convenience of one
 * device, as the records are what everyone shares, so it stays here and never reaches the server.
 */
const MAX_BYTES = 64 * 1024;
const MAX_KEYS = 100;

type Kept = Record<string, unknown>;
type Answer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };
const refused = (message: string): Answer => ({ ok: false, error: { code: "invalid_request", message } });

export function createAppState(storage: Pick<Storage, "getItem" | "setItem"> | null, name: string) {
  let memory: string | null = null;
  const read = (): Kept => {
    try {
      const kept = JSON.parse(storage?.getItem(name) ?? memory ?? "{}") as unknown;
      return kept && typeof kept === "object" && !Array.isArray(kept) ? (kept as Kept) : {};
    } catch {
      return {};
    }
  };
  return (method: string, params: Record<string, unknown>): Answer => {
    const kept = new Map(Object.entries(read()));
    if (method === "doug/state/keys") return { ok: true, result: { keys: [...kept.keys()] } };
    const { key } = params;
    if (typeof key !== "string" || !key || key.length > 128) return refused("Name a key.");
    if (method === "doug/state/get") return { ok: true, result: { value: kept.get(key) ?? null } };
    if (method === "doug/state/delete" || params.value === null || params.value === undefined) kept.delete(key);
    else kept.set(key, params.value);
    const text = JSON.stringify(Object.fromEntries(kept));
    if (kept.size > MAX_KEYS || text.length > MAX_BYTES) return refused("The app keeps too much here.");
    try {
      if (!storage) throw new Error("no storage");
      storage.setItem(name, text);
    } catch {
      // A browser that keeps nothing: for this visit, then.
      memory = text;
    }
    return { ok: true, result: { ok: true } };
  };
}
