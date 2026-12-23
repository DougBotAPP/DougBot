import { createHash } from "node:crypto";
import { TtlCache } from "../cache";

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function digest(s: string) {
  return createHash("sha256").update(s).digest("hex");
}

// Only table data is eligible. Never reconstruct controls from cached text or reuse a ref.
export class AppChanges {
  private readonly previous = new TtlCache<{ identity: string; rows: string[] }>(30000, 64);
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
    if (
      lines.length > 1000 ||
      lines.some((l) => /^\s*(?:alert|dialog|alertdialog|notification|sheet|status|banner)\b/i.test(l))
    )
      return text;
    const identity = digest(JSON.stringify([data.window.id, data.window.title]));
    const rows = lines.map((line) => digest(line.replace(/ \[@[a-z0-9]+:e\d+\]$/, "")));
    this.previous.set(key, { identity, rows });
    if (!prev || identity !== prev.identity || rows.length !== prev.rows.length) return text;
    const result: string[] = [];
    let omitted = 0;
    for (const [i, line] of lines.entries()) {
      if (
        /^\s*(?:row|cell|gridcell|rowheader) "/i.test(line) &&
        rows[i] === prev.rows[i] &&
        !/\) (?:\[|$)/.test(line)
      ) {
        omitted++;
        continue;
      }
      result.push(line);
    }
    const compact = `Omitted ${omitted} unchanged table entries. Previous refs expired. Read the full app before acting on omitted entries.\n${result.join("\n")}`;
    return omitted && compact.length < text.length ? compact : text;
  }
}
