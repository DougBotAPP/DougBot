const CHUNK_SIZE = 8192;

/** Bytes as base64url without padding (RFC 4648 §5). */
export function base64url(bytes: Uint8Array): string {
  // Encode in bounded chunks so large payloads never exceed the JS argument stack limit.
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE));
  }
  const encoded = btoa(binary);
  let end = encoded.length;
  if (end > 0 && encoded.charCodeAt(end - 1) === 61) end--;
  if (end > 0 && encoded.charCodeAt(end - 1) === 61) end--;
  return (end === encoded.length ? encoded : encoded.slice(0, end)).replace(/\+/g, "-").replace(/\//g, "_");
}
