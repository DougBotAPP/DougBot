import { TtlCache } from "../cache";

const BLOCKING_RE = /^\s*(?:alert|dialog|alertdialog|notification|sheet|status|banner)\b/i;
const ROW_RE = /^\s*(?:row|cell|gridcell|rowheader) "/i;
const STATE_RE = /\) (?:\[|$)/;
const REF_END_RE = / \[@[a-z0-9]+:e\d+\]$/;

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function digest(s: string) {
  return new Bun.CryptoHasher("sha256").update(s).digest("hex");
}

// Only table data is eligible. Never reconstruct controls from cached text or reuse a ref.
export class AppChanges {
  private readonly previous = new TtlCache<{ identity: string; rows: (string | null)[] }>(30000, 64);
  render(key: string, data: unknown, text: string, enabled: boolean) {
    const prev = this.previous.get(key);
    this.previous.delete(key);
    if (
      !enabled ||
      !record(data) ||
      data.complete !== true ||
      !record(data.window) ||
      typeof data.window.id !== "string" ||
      !data.window.id ||
      typeof data.window.title !== "string" ||
      !data.window.title
    )
      return text;
    const lines = text.split("\n");
    if (lines.length > 1000 || lines.some((l) => BLOCKING_RE.test(l))) return text;
    const rows: (string | null)[] = new Array(lines.length);
    let hasEligible = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      if (ROW_RE.test(line) && !STATE_RE.test(line)) {
        rows[i] = digest(line.replace(REF_END_RE, ""));
        hasEligible = true;
      } else {
        rows[i] = null;
      }
    }
    if (!hasEligible) return text;
    const identity = digest(JSON.stringify([data.window.id, data.window.title]));
    this.previous.set(key, { identity, rows });
    if (!prev || identity !== prev.identity || rows.length !== prev.rows.length) return text;
    const result: string[] = [];
    let omitted = 0;
    for (let i = 0; i < lines.length; i++) {
      const row = rows[i];
      if (row !== null && row === prev.rows[i]) {
        omitted++;
        continue;
      }
      result.push(lines[i] as string);
    }
    const compact = `Omitted ${omitted} unchanged table entries. Previous refs expired. Read the full app before acting on omitted entries.\n${result.join("\n")}`;
    return omitted && compact.length < text.length ? compact : text;
  }
}
