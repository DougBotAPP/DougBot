import { SIGNATURE_INK, signatureName, signatureSize, visibleSignature } from "@dougbot/client/lib/signature-pad";

export function suggestedSignature(name: string) {
  const text = signatureName(name);
  if (!text) return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const font = 'italic 96px "Snell Roundhand", "Segoe Script", cursive';
  ctx.font = font;
  canvas.width = Math.min(1600, Math.ceil(ctx.measureText(text).width) + 64);
  canvas.height = 160;
  ctx.font = font;
  ctx.fillStyle = SIGNATURE_INK;
  ctx.fillText(text, 32, 112, canvas.width - 64);
  return canvas.toDataURL("image/png");
}

export async function uploadedSignature(file: File) {
  if (!["image/png", "image/jpeg"].includes(file.type) || file.size > 10_000_000)
    throw new Error("Invalid signature file");
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const { width, height } = signatureSize(image.width, image.height);
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(image, 0, 0, width, height);
    if (!visibleSignature(ctx.getImageData(0, 0, width, height).data)) throw new Error("Blank signature");
    return canvas.toDataURL("image/png");
  } finally {
    image.close();
  }
}
