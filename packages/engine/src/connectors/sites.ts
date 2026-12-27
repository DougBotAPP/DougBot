/**
 * What else names a connector (by id: a catalog connector's or a one-click preset's), and the sites where a person
 * uses that service by hand. An agent asked to sign in to one of those sites in its browser suggests the connector
 * first (`browserFirst`, tools/connector-first.ts), and "Meta Business Suite" finds Meta Ads.
 *
 * A site is a host, matched exactly or with `www.`, optionally with the path it starts with
 * (`docs.google.com/spreadsheets`); one that starts with a dot is any host under that domain (`.atlassian.net`).
 */
export const CONNECTOR_NAMES: Record<string, readonly string[]> = {
  "meta-ads": [
    "Facebook Ads",
    "Instagram Ads",
    "Ads Manager",
    "Meta Business",
    "Meta Business Suite",
    "Business Manager",
  ],
  "google-ads": ["Google AdWords", "AdWords", "Google Ads Manager"],
  facebook: ["Facebook Pages"],
  x: ["Twitter"],
  "tiktok-ads": ["TikTok Ads Manager", "TikTok for Business"],
  "microsoft-teams": ["Teams"],
  youtube: ["YouTube Studio"],
  whatsapp: ["WhatsApp Business"],
  "google-workspace": [
    "gmail",
    "google mail",
    "google calendar",
    "agenda",
    "google drive",
    "drive",
    "google workspace",
  ],
};

export const CONNECTOR_SITES: Record<string, readonly string[]> = {
  github: ["github.com"],
  sentry: [".sentry.io"],
  linear: ["linear.app"],
  notion: ["notion.so", "notion.com"],
  drive: ["drive.google.com"],
  "google-docs": ["docs.google.com/document"],
  "google-sheets": ["docs.google.com/spreadsheets", "sheets.google.com"],
  "google-slides": ["docs.google.com/presentation", "slides.google.com"],
  "google-calendar": ["calendar.google.com"],
  onedrive: ["onedrive.live.com"],
  atlassian: [".atlassian.net"],
  slack: [".slack.com"],
  "microsoft-teams": ["teams.microsoft.com", "teams.live.com"],
  asana: ["app.asana.com"],
  stripe: ["dashboard.stripe.com"],
  supabase: ["supabase.com/dashboard"],
  intercom: ["app.intercom.com"],
  zendesk: [".zendesk.com"],
  paypal: ["paypal.com"],
  square: ["app.squareup.com", "squareup.com/dashboard"],
  webflow: ["webflow.com/dashboard"],
  zapier: ["zapier.com/app"],
  canva: ["canva.com"],
  gitlab: ["gitlab.com"],
  neon: ["console.neon.tech"],
  netlify: ["app.netlify.com"],
  vercel: ["vercel.com"],
  railway: ["railway.com"],
  datadog: ["app.datadoghq.com"],
  monday: [".monday.com"],
  clickup: ["app.clickup.com"],
  todoist: ["app.todoist.com"],
  figma: ["figma.com"],
  airtable: ["airtable.com"],
  dropbox: ["dropbox.com"],
  miro: ["miro.com"],
  hubspot: ["app.hubspot.com"],
  salesforce: [".lightning.force.com", ".my.salesforce.com"],
  attio: ["app.attio.com"],
  calendly: ["calendly.com"],
  mixpanel: ["mixpanel.com"],
  amplitude: ["app.amplitude.com"],
  klaviyo: ["klaviyo.com"],
  elevenlabs: ["elevenlabs.io/app"],
  semrush: ["semrush.com"],
  ahrefs: ["app.ahrefs.com"],
  wix: ["manage.wix.com"],
  contentful: ["app.contentful.com"],
  jotform: ["jotform.com"],
  tally: ["tally.so"],
  "meta-ads": ["adsmanager.facebook.com", "business.facebook.com"],
  facebook: ["facebook.com", "business.facebook.com"],
  instagram: ["instagram.com"],
  linkedin: ["linkedin.com"],
  youtube: ["youtube.com", "studio.youtube.com"],
  pinterest: ["pinterest.com"],
  reddit: ["reddit.com"],
  whatsapp: ["web.whatsapp.com"],
  telegram: ["web.telegram.org"],
  x: ["x.com", "twitter.com"],
  threads: ["threads.com", "threads.net"],
  tiktok: ["tiktok.com"],
  "tiktok-ads": ["ads.tiktok.com"],
  "google-ads": ["ads.google.com"],
  gmail: ["mail.google.com"],
  outlook: ["outlook.live.com", "outlook.office.com", "outlook.office365.com"],
  icloud: ["icloud.com/mail"],
  "google-workspace": [
    "mail.google.com",
    "calendar.google.com",
    "drive.google.com",
    "docs.google.com",
    "sheets.google.com",
    "slides.google.com",
  ],
};

interface ExactSite {
  id: string;
  order: number;
  path: string;
  pathSlash: string;
}

interface SuffixSite {
  id: string;
  order: number;
  bare: string;
  suffix: string;
  path: string;
  pathSlash: string;
}

const EXACT_HOSTS = new Map<string, ExactSite[]>();
const SUFFIX_HOSTS: SuffixSite[] = [];

{
  let order = 0;
  for (const [id, sites] of Object.entries(CONNECTOR_SITES)) {
    const idx = order++;
    for (const site of sites) {
      const slash = site.indexOf("/");
      const siteHost = slash < 0 ? site : site.slice(0, slash);
      const sitePath = slash < 0 ? "" : site.slice(slash);
      const pathSlash = sitePath ? `${sitePath}/` : "";
      if (siteHost.startsWith(".")) {
        SUFFIX_HOSTS.push({ id, order: idx, bare: siteHost.slice(1), suffix: siteHost, path: sitePath, pathSlash });
      } else {
        const entry: ExactSite = { id, order: idx, path: sitePath, pathSlash };
        for (const h of [siteHost, `www.${siteHost}`]) {
          const list = EXACT_HOSTS.get(h);
          if (list) list.push(entry);
          else EXACT_HOSTS.set(h, [entry]);
        }
      }
    }
  }
}

/** The connectors whose service a web address is a page of (`https://business.facebook.com/…`: Meta Ads, Facebook). */
export function connectorsForUrl(raw: string): string[] {
  if (!URL.canParse(raw)) return [];
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") return [];
  const lower = url.hostname.toLowerCase();
  const host = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  const pathname = url.pathname;
  const out: string[] = [];
  let exactHits = 0;
  const exact = EXACT_HOSTS.get(host);
  if (exact) {
    for (const e of exact) {
      if (e.path === "" || pathname === e.path || pathname.startsWith(e.pathSlash)) {
        if (!out.includes(e.id)) {
          out.push(e.id);
          exactHits++;
        }
      }
    }
  }
  let suffixHits = 0;
  for (const s of SUFFIX_HOSTS) {
    if (
      (host === s.bare || host.endsWith(s.suffix)) &&
      (s.path === "" || pathname === s.path || pathname.startsWith(s.pathSlash))
    ) {
      if (!out.includes(s.id)) {
        out.push(s.id);
        suffixHits++;
      }
    }
  }
  // Preserve CONNECTOR_SITES key order if a URL ever matches both exact and suffix rules.
  if (exactHits > 0 && suffixHits > 0) {
    const orderOf = new Map<string, number>();
    if (exact) for (const e of exact) orderOf.set(e.id, e.order);
    for (const s of SUFFIX_HOSTS) if (!orderOf.has(s.id)) orderOf.set(s.id, s.order);
    out.sort((a, b) => (orderOf.get(a) ?? 0) - (orderOf.get(b) ?? 0));
  }
  return out;
}
