import type { AppLocale } from "@dougbot/i18n/locale";

const countries: Record<AppLocale, string> = {
  "pt-BR": "BR PT AO CV GW MZ ST TL",
  en: "US GB AU NZ IE CA SG JM TT BS BB GH NG KE UG ZA PH",
  es: "ES MX AR CL CO PE UY PY EC BO VE CR PA SV GT HN NI CU DO PR GQ",
  fr: "FR MC SN CI ML BF NE GA GN CD CG TG BJ",
  de: "DE AT LI",
  it: "IT SM VA",
  nl: "NL SR",
  ja: "JP",
  ko: "KR",
  "zh-Hans": "CN TW HK MO",
  id: "ID",
  tr: "TR",
  pl: "PL",
  ru: "RU",
};

const COUNTRY_TO_LOCALE = new Map<string, AppLocale>();
for (const language of Object.keys(countries) as AppLocale[]) {
  for (const code of countries[language].split(" ")) {
    if (!COUNTRY_TO_LOCALE.has(code)) COUNTRY_TO_LOCALE.set(code, language);
  }
}

export function countryLocale(country: string, device: AppLocale): AppLocale {
  const code = country.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return device;
  if (code === "CA" && device === "fr") return "fr";
  if (code === "BE") return device === "fr" || device === "de" ? device : "nl";
  if (code === "CH") return device === "fr" || device === "it" ? device : "de";
  return COUNTRY_TO_LOCALE.get(code) ?? device;
}

type Probe = (url: string, options: RequestInit) => Promise<Response>;

export async function locateLanguage(device: AppLocale, probe: Probe, sameOrigin = false): Promise<AppLocale> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await probe(sameOrigin ? "/cdn-cgi/trace" : "https://www.cloudflare.com/cdn-cgi/trace", {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/plain")) return device;
    const country = /^loc=([A-Z]{2})\r?$/m.exec(await response.text())?.[1];
    return country ? countryLocale(country, device) : device;
  } catch {
    return device;
  } finally {
    clearTimeout(timer);
  }
}
