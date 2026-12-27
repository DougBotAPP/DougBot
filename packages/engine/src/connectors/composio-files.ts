import { DRIVE_FILE_INPUT } from "../drive-file";

/**
 * Files into Composio actions. Composio marks an input that takes a file (`file_uploadable`) and wants the file stored
 * there first, named by a key. Agents know Drive files by their ids, so the input they see is an id (`fileInputs`), and
 * the call puts the stored file in its place (`fillFileInputs`).
 */

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** A schema with every file input as a Drive file's id; the mark stays, so the call knows where the files go. */
export function fileInputs<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map(fileInputs) as T;
  if (!isRecord(schema)) return schema;
  if (schema.file_uploadable === true) {
    const said = typeof schema.description === "string" ? `${schema.description} ` : "";
    return { type: "string", file_uploadable: true, description: `${said}${DRIVE_FILE_INPUT}` } as T;
  }
  return Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, fileInputs(v)])) as T;
}

const FILL_CONCURRENCY = 6;

async function mapBounded<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

/** The input with each Drive file's id where the schema takes a file replaced by what `store` answers for it. */
export async function fillFileInputs(
  schema: unknown,
  value: unknown,
  store: (id: string) => Promise<unknown>,
): Promise<unknown> {
  if (!isRecord(schema)) return value;
  if (schema.file_uploadable === true) return typeof value === "string" && value ? store(value) : value;
  let out = value;
  for (const ways of [schema.anyOf, schema.oneOf]) {
    if (!Array.isArray(ways)) continue;
    for (const way of ways) {
      const filled = await fillFileInputs(way, out, store);
      if (filled !== out) {
        out = filled;
        break;
      }
    }
  }
  if (Array.isArray(out) && isRecord(schema.items)) {
    const itemSchema = schema.items;
    const items = await mapBounded(out, (item) => fillFileInputs(itemSchema, item, store), FILL_CONCURRENCY);
    if (items.some((item, i) => item !== (out as unknown[])[i])) out = items;
  } else if (isRecord(out) && isRecord(schema.properties)) {
    const record = out;
    const entries = Object.entries(schema.properties).filter(([key]) => key in record);
    if (entries.length > 0) {
      const vals = await mapBounded(entries, ([key, sub]) => fillFileInputs(sub, record[key], store), FILL_CONCURRENCY);
      let changed = false;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry && vals[i] !== record[entry[0]]) {
          changed = true;
          break;
        }
      }
      if (changed) {
        const filled: Json = { ...record };
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry) filled[entry[0]] = vals[i];
        }
        out = filled;
      }
    }
  }
  return out;
}
