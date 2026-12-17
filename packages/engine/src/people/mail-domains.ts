/** Mailbox providers: an address there says nothing about a company's site. */
const PROVIDERS =
  /^(?:(?:gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|rocketmail|icloud|me|mac|aol|uol|bol|terra|ig|globo|globomail|r7|zipmail|oi|superig|veloxmail|brturbo|onda|sercomtel|netsite|pop|protonmail|proton|gmx|zoho|mail)\.(?:com|com\.br|net|net\.br|me|org|es|fr)|.*\.(?:gov|jus|leg|mp|mil)\.br)$/;

/** An accountant's office signs many companies up with its own address; `.cnt.br` is the profession's own ending. */
const ACCOUNTANTS =
  /contab|contad|audit|\.cnt\.br$|assessor|escritorio|fiscal|tribut|despach|legaliza|consultoria|paralegal|cont(?:\.|$)/;

export const isMailProvider = (domain: string): boolean => PROVIDERS.test(domain.toLowerCase());

/** Whether an address kept in the register is likely the accountant's, not the company's. */
export const isAccountantMail = (email: string): boolean =>
  ACCOUNTANTS.test(email.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, ""));

export const domainOf = (email: string): string => (email.split("@")[1] ?? "").trim().toLowerCase();

/** The domain of an email that is the company's own, or "". */
export function ownDomain(email: string): string {
  const domain = domainOf(email);
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)) return "";
  return isMailProvider(domain) || isAccountantMail(email) ? "" : domain;
}
