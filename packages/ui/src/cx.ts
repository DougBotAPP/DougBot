/** Joins class names, skipping falsy values. */
export function cx(...names: Array<string | false | null | undefined>): string {
  let out = "";
  for (let i = 0; i < names.length; i++) {
    const n = names[i];
    if (n) out = out ? `${out} ${n}` : n;
  }
  return out;
}
