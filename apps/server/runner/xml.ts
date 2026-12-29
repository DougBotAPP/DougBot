const NEEDS_ESCAPE = /[&<>"]/;

/** Text for an XML element or a double-quoted attribute. */
export function xmlEscape(s: string) {
  const len = s.length;
  if (len > 64 && !NEEDS_ESCAPE.test(s)) return s;
  let out = "";
  let last = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c > 62) continue;
    let rep: string;
    if (c === 38) rep = "&amp;";
    else if (c === 60) rep = "&lt;";
    else if (c === 62) rep = "&gt;";
    else if (c === 34) rep = "&quot;";
    else continue;
    if (i > last) out += s.slice(last, i);
    out += rep;
    last = i + 1;
  }
  if (last === 0) return s;
  return last < len ? out + s.slice(last) : out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** An element's text or an attribute's value, its five named entities read back. */
export function xmlUnescape(s: string) {
  return s.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name] ?? "");
}
