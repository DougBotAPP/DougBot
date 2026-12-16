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

export function printMasks(lines: PrintLine[], aspect: number): PrintMask[] {
  const masks: PrintMask[] = [];
  for (const line of lines) {
    const text = line.text.trim();
    const rect = clipArea(line);
    if (!rect || !text || masks.length >= 32) continue;
    const height = rect.bottom - rect.top;
    const header =
      rect.top < 0.19 && /^(?:\p{Lu}[\p{L}'-]+(?:\s+(?:da|de|dos|do|das))?\s+){1,3}\p{Lu}[\p{L}'-]+$/u.test(text);
    let kind: PrintMask["kind"];
    if (
      /\b(?:rua|avenida|alameda|travessa|rodovia|estrada|street|road|cep|endereço|address)\b|\b(?:av|r|trav)\.\s+/i.test(
        text,
      )
    )
      kind = "address";
    else if (/[\w.+-]+\s*@\s*[\w.-]+|\+?\d(?:[\s()./-]*\d){7,}/.test(text)) kind = "contact";
    else if (
      /(?:#\s*\d{3,}|\b(?:pedido|order)\b.{0,16}\d{3,}|\b(?:cpf|cnpj|pix|rg|iban|conta|agência|senha|password)\b\s*[:#\d-]|(?:R\$|US\$|€)\s*\d)/i.test(
        text,
      )
    )
      kind = "number";
    else if (header || /^(?:nome|cliente|name)\s*:/i.test(text)) kind = "name";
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
    if ((header || kind === "contact") && rect.top < 0.19 && rect.left > 0.07 && rect.left < 0.55) {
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
