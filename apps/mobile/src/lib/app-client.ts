/**
 * The header that says a request comes from the phone app (ADR 0035 §3): no `Origin`, and this instead. It goes under
 * DougBot's own name and under the one DougBot had before it (docs/adr/doug-0209-dougbot-wire-names.md): a server
 * that has not updated yet reads only the older name, and the app talks to servers people run themselves.
 */
export const APP_CLIENT_HEADERS: Readonly<Record<string, string>> = {
  "X-DougBot-Client": "mobile",
  /** Servers older than doug-0209 read only this one. */
  "X-Agentes-Client": "mobile",
};
