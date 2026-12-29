import { cutText, pgSafeText } from "./text";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const REF_RE = /^@?e\d{1,6}$/;

/** `screenshot --annotate`'s numbered elements, as the protocol carries them. */
export function captureMarks(v: unknown) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (let i = 0, lim = Math.min(v.length, 500); i < lim; i++) {
    const a = v[i];
    if (!isRecord(a) || typeof a.ref !== "string" || !REF_RE.test(a.ref) || !isRecord(a.box)) continue;
    const box = a.box;
    out.push({
      ref: a.ref.charCodeAt(0) === 64 ? a.ref.slice(1) : a.ref,
      number: Number.isFinite(a.number) ? (a.number as number) : 0,
      role: typeof a.role === "string" ? pgSafeText(cutText(a.role, 64)) : "",
      ...(typeof a.name === "string" ? { name: pgSafeText(cutText(a.name, 200)) } : {}),
      box: {
        x: Number.isFinite(box.x) ? (box.x as number) : 0,
        y: Number.isFinite(box.y) ? (box.y as number) : 0,
        width: Number.isFinite(box.width) ? (box.width as number) : 0,
        height: Number.isFinite(box.height) ? (box.height as number) : 0,
      },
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
