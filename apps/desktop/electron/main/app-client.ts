/**
 * The header the phone app sends instead of an `Origin` (ADR 0035), which the desktop's own calls to a server send
 * too. It goes under DougBot's own name and under the one DougBot had before it
 * (docs/adr/doug-0209-dougbot-wire-names.md): a server not yet updated reads only the older name.
 */
export const APP_CLIENT_HEADERS: Readonly<Record<string, string>> = {
  "X-DougBot-Client": "mobile",
  /** Servers older than doug-0209 read only this one. */
  "X-Agentes-Client": "mobile",
};
