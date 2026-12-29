/** An id the app passes on (`orgId`, a home's, a link's): letters, digits, `-` and `_`, at most 64. */
export function goodId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && /^[A-Za-z0-9_-]+$/.test(id);
}

/** A runner home's id: ours (random hex, or an organization's id for the server here's homes), never a path. */
export function validHomeId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && /^[a-z0-9-]+$/.test(id);
}

/** Whether a UTF-16 unit is a control character (Unicode category Cc: C0, DEL and C1). */
const isControlUnit = (code: number): boolean => code <= 0x1f || (code >= 0x7f && code <= 0x9f);

/** Whether `text` has a control character (Unicode category Cc). */
export const hasControl = (text: string): boolean => {
  for (let i = 0; i < text.length; i += 1) if (isControlUnit(text.charCodeAt(i))) return true;
  return false;
};

/** Whether `text` has a control character or any white space: not a single word of an address. */
export const hasControlOrSpace = (text: string): boolean => hasControl(text) || /\s/.test(text);

/** The first `max` characters (code points, as Rust's `chars().take(n)`). */
export function takeChars(text: string, max: number): string {
  if (!(max > 0)) return "";
  if (text.length <= max) return text;
  let end = 0;
  let count = 0;
  while (end < text.length && count < max) {
    const code = text.charCodeAt(end);
    end +=
      code >= 0xd800 && code <= 0xdbff && end + 1 < text.length && (text.charCodeAt(end + 1) & 0xfc00) === 0xdc00
        ? 2
        : 1;
    count += 1;
  }
  return end === text.length ? text : text.slice(0, end);
}
