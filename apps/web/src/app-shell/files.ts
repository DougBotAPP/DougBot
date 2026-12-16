/** The file an app asked to save, as the person is shown it and gets it. */
export interface AppDownload {
  filename: string;
  blob: Blob;
}

const MAX_BYTES = 20 * 1024 * 1024;

/** A name with no folder, control or direction-changing character in it: what is read is what is saved. */
export function downloadName(raw: unknown): string {
  const name = Array.from(typeof raw === "string" ? raw : "")
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      const turns =
        (code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
      const c1 = code >= 0x80 && code <= 0x9f;
      return code > 0x1f && code !== 0x7f && !c1 && !turns && !'/\\:*?"<>|'.includes(ch);
    })
    .slice(0, 120)
    .join("")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return name || "file";
}

/**
 * The bytes as a plain file, whatever type the app said: a page saved from here must never open as one of this address's.
 */
export function appDownload(params: Record<string, unknown>): AppDownload | null {
  const { content, encoding } = params;
  if (typeof content !== "string" || content.length > MAX_BYTES * 1.4) return null;
  let part: BlobPart = content;
  if (encoding === "base64") {
    try {
      part = Uint8Array.from(atob(content), (ch) => ch.charCodeAt(0));
    } catch {
      return null;
    }
  }
  const blob = new Blob([part], { type: "application/octet-stream" });
  return blob.size > MAX_BYTES ? null : { filename: downloadName(params.filename), blob };
}
