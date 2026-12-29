/** Read only the suffix. A pattern with an unanchored start rescans long runs of interior slashes. */
export function withoutTrailingSlashes(address: string): string {
  let end = address.length;
  while (end > 0 && address.charAt(end - 1) === "/") end--;
  return address.slice(0, end);
}

/** MCP presets and connected accounts compare the entire address case-insensitively. */
export const serverKey = (address: string) => withoutTrailingSlashes(address).toLowerCase();
