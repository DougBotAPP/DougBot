export interface Area {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface PrintLine extends Area {
  text: string;
}
export interface PrintMask extends Area {
  kind: "contact" | "address" | "number" | "name" | "avatar" | "manual";
}

export function printCandidate(file: { type: string; name: string }) {
  return (
    /^image\/(png|jpe?g|webp|bmp|heic|heif|avif)$/i.test(file.type) ||
    /\.(png|jpe?g|webp|bmp|heic|heif|avif)$/i.test(file.name)
  );
}

export function clipArea(area: Area): Area | null {
  const clipped = {
    left: Math.max(0, area.left),
    top: Math.max(0, area.top),
    right: Math.min(1, area.right),
    bottom: Math.min(1, area.bottom),
  };
  return clipped.left < clipped.right && clipped.top < clipped.bottom ? clipped : null;
}

const HEADER_RE = /^(?:\p{Lu}[\p{L}'-]+(?:\s+(?:da|de|dos|do|das))?\s+){1,3}\p{Lu}[\p{L}'-]+$/u;
const ADDRESS_RE =
  /\b(?:rua|avenida|alameda|travessa|rodovia|estrada|street|road|cep|endereço|address)\b|\b(?:av|r|trav)\.\s+/i;
const NUMBER_RE =
  /(?:#\s*\d{3,}|\b(?:pedido|order)\b.{0,16}\d{3,}|\b(?:cpf|cnpj|pix|rg|iban|conta|agência|senha|password)\b\s*[:#\d-]|(?:R\$|US\$|€)\s*\d)/i;
const NAME_PREFIX_RE = /^(?:nome|cliente|name)\s*:/i;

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

function isEmailHostChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 45;
}

function isPhoneSep(c: number): boolean {
  return c === 40 || c === 41 || c === 46 || c === 47 || c === 45 || isWsCode(c);
}

/** Linear-time match for an email address or an 8+ digit phone number without regex backtracking. */
function looksLikeContact(text: string): boolean {
  const n = text.length;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    let l = at - 1;
    while (l >= 0 && isWsCode(text.charCodeAt(l))) l--;
    if (l < 0 || !isEmailLocalChar(text.charCodeAt(l))) continue;
    let r = at + 1;
    while (r < n && isWsCode(text.charCodeAt(r))) r++;
    if (r < n && isEmailHostChar(text.charCodeAt(r))) return true;
  }
  let digits = 0;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      digits++;
      if (digits >= 8) return true;
    } else if (digits > 0 && !isPhoneSep(c)) {
      digits = 0;
    }
  }
  return false;
}

export function printMasks(lines: PrintLine[], aspect: number): PrintMask[] {
  const masks: PrintMask[] = [];
  for (const line of lines) {
    if (masks.length >= 32) break;
    const text = line.text.trim();
    const rect = clipArea(line);
    if (!rect || !text) continue;
    const height = rect.bottom - rect.top;
    let headerChecked = false;
    let header = false;
    const isHeader = () => {
      if (!headerChecked) {
        headerChecked = true;
        header = rect.top < 0.19 && HEADER_RE.test(text);
      }
      return header;
    };
    let kind: PrintMask["kind"];
    if (ADDRESS_RE.test(text)) kind = "address";
    else if (looksLikeContact(text)) kind = "contact";
    else if (NUMBER_RE.test(text)) kind = "number";
    else if (isHeader() || NAME_PREFIX_RE.test(text)) kind = "name";
    else continue;
    const pad = height * 0.24;
    const padded = clipArea({
      left: rect.left - pad / aspect,
      top: rect.top - pad,
      right: rect.right + pad / aspect,
      bottom: rect.bottom + pad,
    });
    if (!padded) continue;
    masks.push({ ...padded, kind });
    if (rect.top < 0.19 && rect.left > 0.07 && rect.left < 0.55 && (kind === "contact" || isHeader())) {
      const size = Math.max(height * 3.4, aspect * 0.12);
      const center = rect.top + height * 0.8;
      const avatar = clipArea({
        left: rect.left - size / aspect,
        top: center - size / 2,
        right: rect.left,
        bottom: center + size / 2,
      });
      if (avatar) masks.push({ ...avatar, kind: "avatar" });
    }
  }
  return masks;
}

export function manualMask(horizontal: number, vertical: number, aspect: number): PrintMask | null {
  const half = Math.min(0.09, 0.047 * aspect);
  const area = clipArea({
    left: horizontal - 0.15,
    right: horizontal + 0.15,
    top: vertical - half,
    bottom: vertical + half,
  });
  return area ? { ...area, kind: "manual" } : null;
}

export function pixels(area: Area, width: number, height: number) {
  const left = Math.floor(area.left * width);
  const top = Math.floor(area.top * height);
  const wide = Math.ceil(area.right * width) - left;
  const tall = Math.ceil(area.bottom * height) - top;
  return { left, top, wide, tall, sigma: Math.max(4, Math.min(64, tall * 0.34)) };
}
