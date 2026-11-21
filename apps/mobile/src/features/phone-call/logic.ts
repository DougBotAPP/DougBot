/**
 * The pure side of asking Doug for a phone call (see `api.ts`): the shapes, the number rule and the fallback's words.
 */
export type PhoneCallStatus = "calling" | "ringing" | "in_call" | "ended" | "failed";

export interface PhoneCallLine {
  who: "agent" | "person";
  text: string;
}

export interface PhoneCallView {
  id: string;
  status: PhoneCallStatus;
  to: string;
  name: string | null;
  /** What the call is for (the brief). */
  purpose: string;
  agentId: string | null;
  channelId: string | null;
  startedAt: string;
  endedAt: string | null;
  seconds: number | null;
  /** What was said, once the call ends (or as it goes, where the line reports it). */
  lines: PhoneCallLine[];
}

export interface PhoneCallAsk {
  to: { kind: "me" } | { kind: "number"; number: string; name?: string };
  purpose: string;
  /** The conversation it was asked in: the card and the transcript go there. */
  channelId?: string;
  agentId?: string;
}

/** A finished call: nothing more will change. */
export const callOver = (s: PhoneCallStatus) => s === "ended" || s === "failed";

/** A number as the phone line takes it: digits with the country code, "+" first ("+55 11 99999-8888" → "+5511999998888"). */
export function phoneNumberOf(raw: string): string | null {
  const digits = raw.replace(/[^\d+]/g, "");
  const plus = digits.startsWith("+");
  const only = digits.replace(/\+/g, "");
  if (only.length < 8 || only.length > 15) return null;
  return plus ? `+${only}` : only.length >= 12 ? `+${only}` : null;
}

/** The words Doug gets when the route isn't there yet: the same request, as a person would write it. */
export function askAsMessage(ask: PhoneCallAsk, myNumber: string | null, lang: "pt" | "en"): string {
  const who =
    ask.to.kind === "me"
      ? lang === "pt"
        ? `Me liga no ${myNumber ?? ""}`
        : `Call me at ${myNumber ?? ""}`
      : lang === "pt"
        ? `Liga para ${ask.to.name ? `${ask.to.name} (${ask.to.number})` : ask.to.number}`
        : `Call ${ask.to.name ? `${ask.to.name} (${ask.to.number})` : ask.to.number}`;
  const about = ask.purpose.trim();
  return about ? `${who}. ${lang === "pt" ? "Sobre" : "About"}: ${about}` : who;
}
