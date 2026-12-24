import { cutText, pgSafeText } from "./text";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** `screenshot --annotate`'s numbered elements, as the protocol carries them. */
export function captureMarks(v: unknown) {
  const out = [];
  if (!Array.isArray(v)) return [];
  for (const a of v.slice(0, 500)) {
    if (!isRecord(a) || typeof a.ref !== "string" || !/^@?e\d{1,6}$/.test(a.ref) || !isRecord(a.box)) continue;
    const box = a.box;
    const n = (k: string) => (Number.isFinite(box[k]) ? (box[k] as number) : 0);
    out.push({
      ref: a.ref.replace(/^@/, ""),
      number: Number.isFinite(a.number) ? (a.number as number) : 0,
      role: typeof a.role === "string" ? pgSafeText(cutText(a.role, 64)) : "",
      ...(typeof a.name === "string" ? { name: pgSafeText(cutText(a.name, 200)) } : {}),
      box: { x: n("x"), y: n("y"), width: n("width"), height: n("height") },
    });
  }
  return out;
}

/** The page is measured in CSS pixels. A failed measurement falls back to the JPEG dimensions. */
export function captureDetails(size: { width: number; height: number }, shot: unknown, measured: unknown) {
  const inner = isRecord(measured) && Array.isArray(measured.result) ? measured.result : [];
  const [w, h] = inner;
  const viewport =
    Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h >= 1
      ? { width: Math.round(w), height: Math.round(h) }
      : size;
  return { ...size, viewport, marks: captureMarks(isRecord(shot) ? shot.annotations : null) };
}
