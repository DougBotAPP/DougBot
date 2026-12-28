/** Mailbox providers: an address there says nothing about a company's site. */
const PROVIDER_LABELS = [
  "gmail",
  "googlemail",
  "hotmail",
  "outlook",
  "live",
  "msn",
  "yahoo",
  "ymail",
  "rocketmail",
  "icloud",
  "me",
  "mac",
  "aol",
  "uol",
  "bol",
  "terra",
  "ig",
  "globo",
  "globomail",
  "r7",
  "zipmail",
  "oi",
  "superig",
  "veloxmail",
  "brturbo",
  "onda",
  "sercomtel",
  "netsite",
  "pop",
  "protonmail",
  "proton",
  "gmx",
  "zoho",
  "mail",
];
const PROVIDER_TLDS = ["com", "com.br", "net", "net.br", "me", "org", "es", "fr"];
const PROVIDER_DOMAINS = new Set<string>();
for (const label of PROVIDER_LABELS) {
  for (const tld of PROVIDER_TLDS) PROVIDER_DOMAINS.add(`${label}.${tld}`);
}
const GOV_BR = /\.(?:gov|jus|leg|mp|mil)\.br$/;

/** An accountant's office signs many companies up with its own address; `.cnt.br` is the profession's own ending. */
const ACCOUNTANTS =
  /contab|contad|audit|\.cnt\.br$|assessor|escritorio|fiscal|tribut|despach|legaliza|consultoria|paralegal|cont(?:\.|$)/;
const ACCOUNTANTS_I =
  /contab|contad|audit|\.cnt\.br$|assessor|escritorio|fiscal|tribut|despach|legaliza|consultoria|paralegal|cont(?:\.|$)/i;
const DOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const NON_ASCII = /[^\u0020-\u007e]/;

const isMailProviderLower = (d: string): boolean =>
  PROVIDER_DOMAINS.has(d) || (d.endsWith(".br") && !d.includes("\n") && !d.includes("\r") && GOV_BR.test(d));

export const isMailProvider = (domain: string): boolean => isMailProviderLower(domain.toLowerCase());

/** Whether an address kept in the register is likely the accountant's, not the company's. */
export const isAccountantMail = (email: string): boolean => {
  if (!NON_ASCII.test(email)) return ACCOUNTANTS_I.test(email);
  return ACCOUNTANTS.test(
    email
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, ""),
  );
};

export const domainOf = (email: string): string => {
  const at = email.indexOf("@");
  if (at < 0) return "";
  const next = email.indexOf("@", at + 1);
  return (next < 0 ? email.slice(at + 1) : email.slice(at + 1, next)).trim().toLowerCase();
};

/** The domain of an email that is the company's own, or "". */
export function ownDomain(email: string): string {
  const domain = domainOf(email);
  if (!DOMAIN_RE.test(domain)) return "";
  return isMailProviderLower(domain) || isAccountantMail(email) ? "" : domain;
}
