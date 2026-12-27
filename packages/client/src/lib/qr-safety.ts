/*
 * What a QR code found in a picture says, read before anything opens: the kind of thing it holds (a link, an e-mail,
 * a phone, a Wi-Fi network, a Pix code, text) and what about it calls for care. Nothing here opens, joins or pays: the
 * apps show this preview and open a link only when the person confirms it. Read on the device, never sent anywhere.
 */

/** What calls for care about a link before it opens. */
export type QrWarning =
  /** Plain http: what goes and comes can be read or changed on the way. */
  | "insecure"
  /** A bare IP address instead of a name. */
  | "ipAddress"
  /** A name in another script, or written as punycode: it can look like a known site and be another. */
  | "lookalike"
  /** A user or password inside the address (`https://bank.com@evil.io`): the site is the part after the @. */
  | "credentials"
  /** A link shortener: where it ends up is only known once it opens. */
  | "shortener"
  /** A port of its own. */
  | "port"
  /** Characters that don't show (direction marks, zero-width): what is read may not be what is there. */
  | "hiddenCharacters";

export type QrPayload =
  | { kind: "link"; url: string; host: string; scheme: "https" | "http"; warnings: QrWarning[] }
  | { kind: "email"; url: string; address: string; subject: string | null; warnings: QrWarning[] }
  | { kind: "phone"; url: string; number: string; warnings: QrWarning[] }
  | { kind: "sms"; url: string; number: string; body: string | null; warnings: QrWarning[] }
  | {
      kind: "wifi";
      ssid: string;
      security: string | null;
      password: string | null;
      hidden: boolean;
      warnings: QrWarning[];
    }
  /** A Pix "copia e cola" code: copied, never paid from here. */
  | { kind: "pix"; code: string; receiver: string | null; amount: string | null; warnings: QrWarning[] }
  /** An address of a kind that never opens from a picture (`javascript:`, `data:`, `file:`, an app's own scheme). */
  | { kind: "blocked"; scheme: string; text: string; warnings: QrWarning[] }
  | { kind: "text"; text: string; warnings: QrWarning[] };

/** Link shorteners: the address doesn't say where it goes. */
const SHORTENERS = /* @__PURE__ */ new Set([
  "bit.ly",
  "bitly.com",
  "tinyurl.com",
  "t.co",
  "goo.gl",
  "is.gd",
  "ow.ly",
  "buff.ly",
  "cutt.ly",
  "rebrand.ly",
  "shorturl.at",
  "rb.gy",
  "t.ly",
  "tiny.cc",
  "s.id",
  "v.gd",
  "qrco.de",
  "qr.io",
  "l.ead.me",
  "encurtador.com.br",
]);

/** Direction marks and zero-width characters, which change what a line reads as without showing. */
const HIDDEN = /[​-‏‪-‮⁦-⁩﻿­]/g;

/** At most this many characters of a code are kept for the preview. */
export const QR_TEXT_MAX = 2000;

const isIp = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");

function linkWarnings(url: URL, raw: string, hidden: boolean): QrWarning[] {
  const warnings: QrWarning[] = [];
  if (url.protocol === "http:") warnings.push("insecure");
  if (isIp(url.hostname)) warnings.push("ipAddress");
  // `URL` writes a name in another script as punycode: either it was punycode or it wasn't ASCII.
  const rawHost = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw)?.[1] ?? "";
  if (url.hostname.split(".").some((label) => label.startsWith("xn--")) || /[^\x20-\x7e]/.test(rawHost))
    warnings.push("lookalike");
  if (url.username || url.password) warnings.push("credentials");
  if (SHORTENERS.has(url.hostname.replace(/^www\./, ""))) warnings.push("shortener");
  if (url.port) warnings.push("port");
  if (hidden) warnings.push("hiddenCharacters");
  return warnings;
}

const WIFI_PREFIX_RE = /^WIFI:/i;
const WIFI_UNESCAPE_RE = /\\(.)/g;
const WIFI_FIELD_RES = {
  S: /(?:^|;|:)S:((?:\\.|[^;])*)/i,
  T: /(?:^|;|:)T:((?:\\.|[^;])*)/i,
  P: /(?:^|;|:)P:((?:\\.|[^;])*)/i,
  H: /(?:^|;|:)H:((?:\\.|[^;])*)/i,
} as const;

/** One `KEY:value;` field of a `WIFI:` code body (backslash escapes understood). */
function wifiField(body: string, key: keyof typeof WIFI_FIELD_RES): string | null {
  const m = WIFI_FIELD_RES[key].exec(body);
  if (m?.[1] === undefined) return null;
  return m[1].includes("\\") ? m[1].replace(WIFI_UNESCAPE_RE, "$1") : m[1];
}

/** The fields of an EMV code (Pix): two digits of id, two of length, the value; nested where asked. */
function emvFields(code: string): Map<string, string> {
  const fields = new Map<string, string>();
  let i = 0;
  while (i + 4 <= code.length) {
    const id = code.slice(i, i + 2);
    const len = Number(code.slice(i + 2, i + 4));
    if (!Number.isInteger(len)) break;
    fields.set(id, code.slice(i + 4, i + 4 + len));
    i += 4 + len;
  }
  return fields;
}

/** What a code holds, for its preview. `text` is the code's raw content. */
export function readQr(text: string): QrPayload {
  const hiddenFound = HIDDEN.test(text);
  HIDDEN.lastIndex = 0;
  const raw = text.replace(HIDDEN, "").trim().slice(0, QR_TEXT_MAX);
  const hiddenWarn: QrWarning[] = hiddenFound ? ["hiddenCharacters"] : [];
  if (!raw) return { kind: "text", text: "", warnings: hiddenWarn };

  if (WIFI_PREFIX_RE.test(raw)) {
    const body = raw.replace(WIFI_PREFIX_RE, ";");
    return {
      kind: "wifi",
      ssid: wifiField(body, "S") ?? "",
      security: wifiField(body, "T"),
      password: wifiField(body, "P"),
      hidden: /^true$/i.test(wifiField(body, "H") ?? ""),
      warnings: hiddenWarn,
    };
  }

  // Pix: an EMV code whose account field names the Central Bank's domain.
  if (/^000201/.test(raw) && /br\.gov\.bcb\.pix/i.test(raw)) {
    const fields = emvFields(raw);
    return {
      kind: "pix",
      code: raw,
      receiver: fields.get("59") ?? null,
      amount: fields.get("54") ?? null,
      warnings: hiddenWarn,
    };
  }

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1]?.toLowerCase() ?? null;
  // "www.site.com/promo" with no scheme: what a browser would open, over https.
  const bare = !scheme && /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i.test(raw);
  if (scheme === "http" || scheme === "https" || bare) {
    try {
      const url = new URL(bare ? `https://${raw}` : raw);
      if (!url.hostname) throw new Error("no host");
      return {
        kind: "link",
        url: url.href,
        host: url.hostname,
        scheme: url.protocol === "http:" ? "http" : "https",
        warnings: linkWarnings(url, bare ? `https://${raw}` : raw, hiddenFound),
      };
    } catch {
      return { kind: "text", text: raw, warnings: hiddenWarn };
    }
  }
  if (scheme === "mailto") {
    const [address = "", query = ""] = raw.slice(7).split("?");
    const subject = new URLSearchParams(query).get("subject");
    return {
      kind: "email",
      url: raw,
      address: safeDecode(address),
      subject: subject ?? null,
      warnings: hiddenWarn,
    };
  }
  if (scheme === "tel") {
    const number = raw.slice(4).replace(/[^\d+*#]/g, "");
    return number
      ? { kind: "phone", url: `tel:${number}`, number, warnings: hiddenWarn }
      : { kind: "text", text: raw, warnings: hiddenWarn };
  }
  if (scheme === "sms" || scheme === "smsto") {
    const rest = raw.slice(scheme.length + 1);
    const [to = "", body = null] = scheme === "smsto" ? rest.split(/:(.*)/s) : [rest.split("?")[0] ?? ""];
    const number = to.replace(/[^\d+]/g, "");
    const fromQuery = scheme === "sms" ? new URLSearchParams(rest.split("?")[1] ?? "").get("body") : body;
    return number
      ? {
          kind: "sms",
          url: `sms:${number}${fromQuery ? `?body=${encodeURIComponent(fromQuery)}` : ""}`,
          number,
          body: fromQuery || null,
          warnings: hiddenWarn,
        }
      : { kind: "text", text: raw, warnings: hiddenWarn };
  }
  // Any other scheme (`javascript:`, `data:`, `file:`, `intent:`, an app's own) never opens from a picture. A
  // "scheme" of digits alone is a time or a ratio ("10:30"), plain text.
  if (scheme && !/^\d+$/.test(scheme) && !/^[a-z]+:\d/i.test(raw)) {
    return { kind: "blocked", scheme, text: raw, warnings: hiddenWarn };
  }
  return { kind: "text", text: raw, warnings: hiddenWarn };
}

function safeDecode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The address a payload opens, after the person confirms; null for what only copies (Wi-Fi, Pix, text, blocked). */
export function qrOpenUrl(payload: QrPayload): string | null {
  switch (payload.kind) {
    case "link":
    case "email":
    case "phone":
    case "sms":
      return payload.url;
    default:
      return null;
  }
}

/** What the copy button copies: the link, the address, the number, the Wi-Fi password, the Pix code, the text. */
export function qrCopyText(payload: QrPayload): string {
  switch (payload.kind) {
    case "link":
      return payload.url;
    case "email":
      return payload.address;
    case "phone":
    case "sms":
      return payload.number;
    case "wifi":
      return payload.password ?? payload.ssid;
    case "pix":
      return payload.code;
    case "blocked":
    case "text":
      return payload.text;
  }
}

/**
 * The host split for reading: the part people trust (the registrable name, "acme.com.br") apart from what comes before
 * it ("login.secure."), so "acme.com.br.evil.io" reads as evil.io.
 */
export function hostParts(host: string): { lead: string; site: string } {
  if (isIp(host)) return { lead: "", site: host };
  const labels = host.split(".");
  // Two-part public suffixes common here and elsewhere (com.br, co.uk…): the site is three labels.
  const twoPart = /^(com|net|org|gov|edu|co|ac|art|blog|app|eco|ind|med|adv|eng|nom|ltd|plc)$/.test(
    labels.at(-2) ?? "",
  );
  const keep = labels.length > 2 && twoPart && (labels.at(-1)?.length ?? 0) === 2 ? 3 : 2;
  return {
    lead: labels.slice(0, -keep).join(".") ? `${labels.slice(0, -keep).join(".")}.` : "",
    site: labels.slice(-keep).join("."),
  };
}
