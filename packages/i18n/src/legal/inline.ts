/** A piece of inline legal text: plain, `**bold**`, or a link (email or https). */
export type LegalInline = { kind: "text" | "bold"; text: string } | { kind: "link"; text: string; href: string };

function isWsCode(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    c === 0xfeff ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function isEmailLocalChar(c: number): boolean {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 46 ||
    c === 43 ||
    c === 45
  );
}

function isHostLabelChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}

/** Matches `[\w-]+(?:\.[\w-]+)+` at `start`, returning its end index or -1. */
function scanEmailHostEnd(s: string, start: number): number {
  const n = s.length;
  let i = start;
  while (i < n && isHostLabelChar(s.charCodeAt(i))) i++;
  if (i === start) return -1;
  let end = -1;
  while (i < n && s.charCodeAt(i) === 46) {
    const segStart = i + 1;
    let j = segStart;
    while (j < n && isHostLabelChar(s.charCodeAt(j))) j++;
    if (j === segStart) break;
    end = j;
    i = j;
  }
  return end;
}

/** Matches `https://[^\s)]+[^\s).,;]` at `start`, returning its end index or -1. */
function scanHttpsEnd(s: string, start: number): number {
  const n = s.length;
  let i = start + 8;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 41 || isWsCode(c)) break;
    i++;
  }
  while (i > start + 8) {
    const c = s.charCodeAt(i - 1);
    if (c === 46 || c === 44 || c === 59) i--;
    else break;
  }
  return i >= start + 10 ? i : -1;
}

function scanLegalPart(part: string, out: LegalInline[]): void {
  const hasAt = part.includes("@");
  const hasHttps = part.includes("https://");
  if (!hasAt && !hasHttps) {
    out.push({ kind: "text", text: part });
    return;
  }
  const n = part.length;
  let last = 0;
  let pos = 0;
  while (pos < n) {
    const nextAt = hasAt ? part.indexOf("@", pos) : -1;
    const nextHttps = hasHttps ? part.indexOf("https://", pos) : -1;
    if (nextAt < 0 && nextHttps < 0) break;
    if (nextAt >= 0 && (nextHttps < 0 || nextAt < nextHttps)) {
      let l = nextAt;
      while (l > last && isEmailLocalChar(part.charCodeAt(l - 1))) l--;
      if (l < nextAt) {
        const emailEnd = scanEmailHostEnd(part, nextAt + 1);
        if (emailEnd > 0) {
          if (l > last) out.push({ kind: "text", text: part.slice(last, l) });
          const text = part.slice(l, emailEnd);
          out.push({ kind: "link", text, href: `mailto:${text}` });
          last = emailEnd;
          pos = emailEnd;
          continue;
        }
      }
      pos = nextAt + 1;
    } else {
      const httpsEnd = scanHttpsEnd(part, nextHttps);
      if (httpsEnd > 0) {
        if (nextHttps > last) out.push({ kind: "text", text: part.slice(last, nextHttps) });
        const text = part.slice(nextHttps, httpsEnd);
        out.push({ kind: "link", text, href: text });
        last = httpsEnd;
        pos = httpsEnd;
      } else {
        pos = nextHttps + 8;
      }
    }
  }
  if (last < n) out.push({ kind: "text", text: part.slice(last) });
}

/** Splits a line into text, bold and links, for any renderer (React in the apps, HTML at build time). */
export function legalInline(line: string): LegalInline[] {
  const out: LegalInline[] = [];
  const parts = line.split("**");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    if (!part) continue;
    if (i % 2 === 1) {
      out.push({ kind: "bold", text: part });
      continue;
    }
    scanLegalPart(part, out);
  }
  return out;
}
