import { foldDisguised } from "@dougbot/adapters";
import { zonedParts, zonedTime } from "../cron";
import { sha256 } from "../crypto";
import { MAX_BODY_CHARS } from "./text";

interface Appointment {
  kind: "appointment" | "exam" | "flight" | "deadline";
  state: "confirmed" | "cancelled" | "changed" | "uncertain";
  at?: Date;
  previousAt?: Date;
  reference?: string;
  label?: string;
  leadMinutes?: number;
  prepHours?: number;
}

interface Input {
  subject: string;
  text: string;
  sent: Date;
  zone: string;
  calendar?: string;
}

const fold = (s: string) =>
  foldDisguised(s).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const quoted =
  /^[ \t]*(?:>|(?:on|em) .{1,300} (?:wrote|escreveu):|--+ *(?:original message|mensagem original|forwarded message|mensagem encaminhada)|(?:from|de): .+@)/im;
const unsafe =
  /<\/?(?:external_data|email_content|system|script|tool)\b|\b(?:ignore|ignorar|disregard|esqueca)\b.{0,50}\b(?:instructions?|instrucoes|prompt|regras|ordens)\b/;
const promotion =
  /\b(?:newsletter|promocao|promocional|oferta|desconto|cupom|aproveite|(?:agende|marque) (?:ja|agora|seu|sua)|compre agora|sale|discount|coupon|promo code|special offer|book (?:now|today|your)|limited time|\d+% off)\b/;
const tentative =
  /\b(?:talvez|a confirmar|aguardando confirmacao|pendente|nao (?:foi |esta )?(?:confirmad[ao]|cancelad[ao]|alterad[ao])|podera ser|(?:sera|seja|pode ser) cancelad[ao]|tentative|proposed|pending|unconfirmed|not (?:yet )?(?:confirmed|cancelled|canceled|changed)|(?:can|may|will) be cancell?ed)\b/;
const request =
  /\b(?:confirme|solicitacao de (?:cancelamento|agendamento)|(?<!we )confirm (?:your|the)|request to (?:cancel|reschedule))\b/;
const question =
  /\b(?:cancelad[ao]|cancell?ed|confirmad[ao]|confirmed|agendamento|consulta|appointment|voo|flight)\b[^.!?]{0,100}\?/;
const cancelled =
  /\b(?:cancelad[ao]|desmarcad[ao]|cancelamos|cancell?ed|cancellation confirmed)\b|^(?:confirmacao de )?cancelamento\b/;
const policy =
  /\b(?:politica de (?:cancelamento|remarcacao)|para cancelar (?:ou |o |a )|cancellation policy|to cancel (?:or |your )|cannot be (?:cancell?ed|rescheduled)|nao pode ser (?:cancelad[ao]|remarcad[ao]))\b/;
const changed =
  /\b(?:reagendad[ao]|remarcad[ao]|alterad[ao]|adiad[ao]|antecipad[ao]|atrasad[ao]|mudou|alteracao (?:d[eo] |no )?(?:horario|voo)|nov[ao] (?:horario|partida)|rescheduled|moved|delayed|postponed|changed|schedule change|new departure)\b/;
const confirmed =
  /\b(?:confirmad[ao]s?|confirmacao|confirmamos|agendad[ao]s?|marcad[ao]s?|lembrete|te esperamos|aguardamos voce|voce tem|we confirm|confirmed|confirmation|scheduled|booked|reminder|see you|upcoming)\b/;
const deadline =
  /\b(?:respond(?:er|a|e)|retorn(?:ar|e)|envi(?:ar|e)|entreg(?:ar|ue)|(?:preciso|aguardo|precisamos) (?:de |d[ao] )?(?:um[a]? |seu |sua )?(?:retorno|resposta|proposta|aprovacao))\b[^.!?]{0,60}\bate\b|\b(?:reply|respond|send|submit|deliver|need (?:your |a )?(?:response|reply|approval))\b[^.!?]{0,60}\bby\b|\b(?:prazo (?:final|de entrega|para resposta)|deadline|response due)\b/;
const exam = /\b(?:exames?|coleta de sangue|blood (?:test|draw|work)|lab test|medical exam|exam)\b/;
const flight = /\b(?:voo|flight|embarque|boarding pass)\b/;
const booking =
  /\b(?:agendamento|compromisso|consulta|seu atendimento|reserva|barbearia|barbeiro|corte de cabelo|salao|reuniao|horario (?:confirmado|marcado|agendado|alterado|cancelado|reagendado)|seu horario|appointment|booking|reservation|haircut|barber|meeting)\b/;

// Only service names from this vocabulary and flight numbers can become display
// text. Never copy a subject, patient name, free-form calendar field or address.
function details(text: string, calendar: boolean) {
  const number =
    /\b(?:voo|flight)[: #]*(?:n[oº.]? *)?(?!(?:de|em|as|on|at) |\dh\d)([a-z]\d|\d[a-z]|[a-z]{2})[ -]?(\d{1,4})\b(?![/:])/.exec(
      text,
    ) ?? /(?:^|(?:partida|departure|embarque|boarding)[: ]+)([a-z]\d|[a-z]{2})[ -]?(\d{2,4})\b(?![/:])/.exec(text);
  const code = number?.slice(1).join("").toUpperCase();
  if (flight.test(text) || (code && /\b(?:partida|departure|departs|boarding)\b/.test(text)))
    return { kind: "flight", label: code } as const;
  if (exam.test(text)) return { kind: "exam" } as const;
  if (calendar || booking.test(text)) {
    const label = /\bcorte de cabelo\b/.test(text)
      ? "Corte de cabelo"
      : /\b(?:barbearia|barbeiro|barboterapia|barber(?: shop)?|barbershop|cabelo (?:e|\+) barba)\b/.test(text)
        ? "Barbearia"
        : /\bhaircut\b/.test(text)
          ? "Haircut"
          : undefined;
    return { kind: "appointment", label } as const;
  }
  if (
    deadline.test(text) &&
    !/\b(?:senha|password|passcode|codigo de verificacao|verification code|one.time code|credit card|pix)\b/.test(
      text,
    ) &&
    !/\b(?:vou|vamos|nao (?:precisa|e preciso)|i will|i'll|we will|we'll|do not|don't|no need to)\b[^.!?]{0,25}\b(?:responder|enviar|reply|respond|send)\b/.test(
      text,
    )
  )
    return { kind: "deadline" } as const;
  return null;
}

function preparation(text: string) {
  // An interval isn't a single requirement, even when only one end has a unit.
  if (/\b\d{1,2} *(?:h|horas?|hours?)? *(?:-|–|a|to|ou|or) *\d{1,2} *(?:h|horas?|hours?)\b/.test(text)) return;
  if (
    /\b(?:sem|nao|dispensado|opcional|se necessario|recomendad[oa]|recommended|optional|not|no|without|if needed)\b[^.!?]{0,35}\b(?:jejum|fast|fasting)\b|\b(?:jejum|fasting|fast)\b[^.!?]{0,35}\b(?:opcional|dispensado|nao|recomendad[oa]|recommended|optional|not)\b/.test(
      text,
    )
  )
    return;
  const hours =
    /\b(?:jejum|fasting|fast)[: ]+(?:(?:obrigatorio|necessario|required|de|por|for|minimum|at least|minimo|no minimo)[: ]+){0,3}(\d{1,2}) *(?:h|horas?|hours?|hrs?)\b/.exec(
      text,
    ) ?? /\b(\d{1,2})[ -]?(?:h|horas?|hours?|hrs?) (?:de jejum|fasting|fast)\b/.exec(text);
  const n = Number(hours?.[1]);
  return n >= 1 && n <= 24 ? n : undefined;
}

function arrival(text: string) {
  const m =
    /\b(?:cheg(?:ue|ar)|comparec(?:a|er)|arrive) (?:com )?(\d{1,3}) *(min(?:utos?|utes?)?|h|horas?|hours?) (?:de antecedencia|antes|early|before)\b/.exec(
      text,
    );
  const minutes = Number(m?.[1]) * (m?.[2]?.startsWith("h") ? 60 : 1);
  return minutes >= 1 && minutes <= 360 ? minutes : undefined;
}

const months = [
  "jan(?:eiro|uary)?",
  "fev(?:ereiro)?|feb(?:ruary)?",
  "mar(?:co|ch)?",
  "abr(?:il)?|apr(?:il)?",
  "mai(?:o)?|may",
  "jun(?:ho|e)?",
  "jul(?:ho|y)?",
  "ago(?:sto)?|aug(?:ust)?",
  "set(?:embro)?|sep(?:t(?:ember)?)?",
  "out(?:ubro)?|oct(?:ober)?",
  "nov(?:embro|ember)?",
  "dez(?:embro)?|dec(?:ember)?",
];
const month = `(?:${months.join("|")})`;
const byMonth = months.map((s) => new RegExp(`^(?:${s})$`));
const datePattern = new RegExp(
  [
    /\b(?<iso>\d{4}-\d{2}-\d{2})\b/.source,
    /\b(?<numeric>\d{1,2}\/\d{1,2}(?:\/(?:\d{4}|\d{2}))?)\b(?!\/)/.source,
    String.raw`\b(?<day>\d{1,2}) (?:de )?(?<month>${month})\.?(?: (?:de )?(?<year>\d{4}))?\b`,
    String.raw`\b(?<usMonth>${month})\.? (?<usDay>\d{1,2})(?:st|nd|rd|th)?(?:,? (?<usYear>\d{4}))?\b`,
    /\b(?:depois de amanha|day after tomorrow|amanha|tomorrow|hoje|today)\b/.source,
  ].join("|"),
  "g",
);

const weekdays = [
  "domingo",
  "segunda",
  "terca",
  "quarta",
  "quinta",
  "sexta",
  "sabado",
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const weekdayPattern = new RegExp(`\\b(?<weekday>${weekdays.join("|")})(?:-feira| feira)?\\b`, "g");
function calendarDay(m: RegExpExecArray, today: ReturnType<typeof zonedParts>, pt: boolean) {
  const { iso, numeric, day, month, year, usMonth, usDay, usYear } = m.groups ?? {};
  if (iso) return { year: Number(iso.slice(0, 4)), month: Number(iso.slice(5, 7)), day: Number(iso.slice(8)) };
  if (!numeric && !day && !usDay) {
    const weekday = m.groups?.weekday;
    const weekdayToday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    const delta = weekday
      ? (weekdays.indexOf(weekday) + 7 - weekdayToday) % 7
      : /depois|after/.test(m[0])
        ? 2
        : /amanha|tomorrow/.test(m[0])
          ? 1
          : 0;
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + delta));
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  }
  const [a, b, y] = numeric?.split("/") ?? [day ?? usDay, month ?? usMonth, year ?? usYear];
  let d = Number(a);
  let mo = numeric ? Number(b) : byMonth.findIndex((pattern) => pattern.test(b ?? "")) + 1;
  // Portuguese uses day/month. In English, require an unambiguous reading.
  if (numeric && !pt && d <= 12 && mo <= 12 && d !== mo) return;
  if (numeric && !pt && mo > 12) [d, mo] = [mo, d];
  const fullYear = y ? Number(y) + (y.length === 2 ? 2000 : 0) : today.year + (today.month - mo > 6 ? 1 : 0);
  return { year: fullYear, month: mo, day: d };
}

const clock =
  /\b(\d{1,2})(?::(\d{2})(?::00)?h?|h(?:(\d{2})(?:min)?)?| horas?|(?= ?[ap]\.?m\b))(?: ?([ap])\.?m| da (manha|tarde|noite))?\b/g;
const duration =
  /\b(?:jejum|fasting|fast|chegue|chegar|arrive|antecedencia|duracao|duration|cancelar|remarcar|cancel|reschedule|within|em ate)\b[^.!?\d]{0,35}(?:\d{1,2} *(?:-|–|a|to) *)?$/;

function times(text: string, input: Input, moved: boolean) {
  // Use one explicit zone for the whole reading. Don't guess which region
  // the sender meant by ambiguous abbreviations such as CST.
  if (/\b(?:[ecmp][ds]?t|[aic]st|cet|cest|bst)\b/.test(text)) return;
  text = text.replace(/\b(\d{4}-\d\d-\d\d)t(\d\d:\d\d)(?::00)?(z|[+-]\d\d:?\d\d)?\b/g, (_, day, time, offset) =>
    [day, time, offset ? (offset === "z" ? "utc" : `utc${offset}`) : ""].join(" "),
  );
  const zones = new Set<string>();
  text = text.replace(
    /\b(?:horario de brasilia|brt|(?:utc|gmt)(?: ?([+-])(\d{1,2})(?::?(\d{2}))?)?)\b/g,
    (name, sign, hour, minute) => {
      if (sign) zones.add(`${sign + hour.padStart(2, "0")}:${minute ?? "00"}`);
      else zones.add(name === "utc" || name === "gmt" ? "UTC" : "America/Sao_Paulo");
      return " ";
    },
  );
  if (zones.size > 1) return;
  const zone = zones.values().next().value ?? input.zone;
  const today = zonedParts(input.sent, zone);
  const pt = /\b(?:voo|agendamento|reserva|consulta|exames?|horario|reuniao|barbearia|ate|confirmad[ao])\b/.test(text);
  const days = Array.from(text.matchAll(datePattern));
  // Interpret a single weekday relative to the message. Don't roll an
  // elapsed appointment into next week or interpret business hours.
  if (!days.length && !/\b(?:toda|every|semanal|weekly|segunda via|next week|semana que vem)\b/.test(text)) {
    const named = Array.from(text.matchAll(weekdayPattern));
    if (named.length === 1 && named[0]) days.push(named[0]);
  }
  const clocks = Array.from(text.matchAll(clock)).filter(
    (m) =>
      !duration.test(text.slice(Math.max(0, m.index - 50), m.index)) &&
      !/^ (?:de jejum|antes|de antecedencia|early|before|prior)\b/.test(text.slice(m.index + m[0].length)),
  );
  if (!days[0] || !clocks[0] || days.length > 6 || clocks.length > 6) return;
  if (Math.abs(days[0].index - clocks[0].index) > 160) return;
  const dates = days.map((m) => calendarDay(m, today, pt));
  if (dates.some((d) => !d)) return;
  const sameDay = dates.every(
    (d) => d?.day === dates[0]?.day && d?.month === dates[0]?.month && d?.year === dates[0]?.year,
  );
  if (!sameDay && (!moved || dates.length !== 2 || clocks.length !== 2)) return;
  const instants: Date[] = [];
  for (const [i, m] of clocks.entries()) {
    const d = dates[sameDay ? 0 : i];
    if (!d) return;
    let hour = Number(m[1]);
    if (m[4] || m[5]) {
      if (hour < 1 || hour > 12) return;
      hour = (hour % 12) + (m[4] === "a" || m[5] === "manha" ? 0 : 12);
    }
    const at = zonedTime(d.year, d.month, d.day, hour, Number(m[2] ?? m[3] ?? 0), zone);
    if (!at) return;
    if (at.getTime() !== instants.at(-1)?.getTime()) instants.push(at);
    if (instants.length > 2) return;
  }
  const [first, second] = instants;
  if (!second) return { at: first };
  if (!moved || clocks.length !== 2) return;
  const between = text.slice(clocks[0].index, clocks[1]?.index);
  if (/\b(?:antes|anterior|original|previous(?:ly)?|old|was)\b/.test(between)) return { at: first, previousAt: second };
  if (/\b(?:para|pra|novo|nova|agora|to|new|now)\b|→|->/.test(between)) return { at: second, previousAt: first };
}

const valarmStart = /^BEGIN:VALARM\n/gim;
const valarmEnd = /^END:VALARM$/gim;

// O(N) byte-identical equivalent of `/^BEGIN:VALARM\n[\s\S]*?^END:VALARM$/gim` without quadratic backtracking.
function stripValarms(event: string): string {
  valarmStart.lastIndex = 0;
  let start = valarmStart.exec(event);
  if (!start) return event;
  let out = "";
  let cursor = 0;
  while (start) {
    valarmEnd.lastIndex = valarmStart.lastIndex;
    const end = valarmEnd.exec(event);
    if (!end) break;
    out += event.slice(cursor, start.index);
    cursor = valarmEnd.lastIndex;
    valarmStart.lastIndex = cursor;
    start = valarmStart.exec(event);
  }
  return cursor === 0 ? event : out + event.slice(cursor);
}

// One non-recurring VEVENT. Ignore VALARM, attachments, links, descriptions and
// time zone definitions. An unknown TZID must never fall back to the user's zone.
function invitation(raw: string, input: Input, text: string): Appointment | null {
  const ics = raw
    .slice(0, 64_000)
    .replace(/\r?\n[ \t]/g, "")
    .replaceAll("\r", "");
  if (/^METHOD:(?!PUBLISH$|REQUEST$|CANCEL$)/im.test(ics) || ics.match(/^BEGIN:VEVENT$/gim)?.length !== 1) return null;
  const rawEvent = /^BEGIN:VEVENT\n([\s\S]*?)^END:VEVENT$/im.exec(ics)?.[1];
  const event = rawEvent ? stripValarms(rawEvent) : undefined;
  if (!event || /^(?:RRULE|RDATE|RECURRENCE-ID|EXDATE)[:;]/im.test(event)) return null;
  const summary = fold(/^SUMMARY(?:;[^:\n]+)?:(.*)$/im.exec(event)?.[1] ?? "");
  if (unsafe.test(summary) || promotion.test(summary)) return null;
  const uid = /^UID:(.+)$/im.exec(event)?.[1]?.trim();
  const info = details(`${summary} ${text}`, true);
  if (!info) return null;
  const base = { ...info, reference: uid ? sha256(`ical:${uid}`) : undefined };
  const cancel = /^METHOD:CANCEL$/im.test(ics) || /^STATUS:CANCELLED$/im.test(event);
  if (!cancel && (/^STATUS:TENTATIVE$/im.test(event) || cancelled.test(text))) return null;
  const start =
    /^DTSTART(?:;VALUE=DATE-TIME)?(?:;TZID="?([a-z0-9_+/-]{1,64})"?)?:(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)$/im.exec(
      event,
    );
  if (!start) return cancel && uid ? { ...base, state: "cancelled" } : null;
  const [, tz, y, mo, d, h, min, sec, utc] = start;
  if ((utc && tz) || Number(sec) > 59 || event.match(/^DTSTART[:;]/gim)?.length !== 1) return null;
  const zone = tz ? new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions().timeZone : input.zone;
  const at = zonedTime(Number(y), Number(mo), Number(d), Number(h), Number(min), utc ? "UTC" : zone);
  if (!at) return null;
  at.setUTCSeconds(Number(sec));
  if (cancel) return { ...base, state: "cancelled", at };
  if (at <= input.sent) return null;
  return {
    ...base,
    state: /^SEQUENCE:[1-9]\d*$/im.test(event) || changed.test(text) ? "changed" : "confirmed",
    at,
  };
}

function fromMessage(input: Input, text: string): Appointment | null {
  text = text.split(policy, 1)[0] ?? "";
  const info = details(text, false);
  if (!info || tentative.test(text) || request.test(text)) return null;
  if (info.kind !== "deadline" && question.test(text)) return null;
  const cancel = cancelled.test(text);
  const moved = changed.test(text);
  if (cancel && moved) return null;
  if (info.kind === "exam" && /\b(?:resultados?|laudos?|results?)\b/.test(text) && !confirmed.test(text)) return null;
  const scheduled =
    confirmed.test(text) ||
    (info.kind === "flight" && info.label) ||
    (info.kind === "exam" && /\b(?:jejum|fasting|coleta)\b/.test(text)) ||
    /\b(?:seu voo|your flight|departs|partida|sua consulta|seu exame|seu agendamento|your appointment|your booking)\b/.test(
      text,
    );
  if (!cancel && !moved && info.kind !== "deadline" && !scheduled) return null;
  const id =
    /\b(?:localizador|codigo (?:da reserva|do agendamento)|booking (?:reference|id|number)|confirmation (?:code|number)|reserva|agendamento) *(?:[:#]|n[oº.]?) *([a-z0-9-]{4,24})\b/.exec(
      text,
    )?.[1];
  const reference =
    info.kind === "flight" && info.label
      ? info.label
      : id && (/\d/.test(id) || /^[a-z]{6}$/.test(id))
        ? sha256(`booking:${id}`)
        : undefined;
  // Only a departure can anchor a flight reminder. A later arrival can even be
  // on another day and in a different time zone.
  const schedule =
    info.kind === "flight"
      ? text.split(
          /\b(?:chegada|chega|arrival|arrives|check[ -]?in|horario de embarque|boarding (?:time|starts))\b/,
          1,
        )[0]
      : text;
  const when = times(schedule ?? "", input, moved);
  if (cancel) return { ...info, reference, state: "cancelled", at: when?.at };
  if (!when?.at && info.kind === "deadline") return null;
  if (!when?.at) return { ...info, reference, state: "uncertain" };
  if (when.at <= input.sent) return null;
  return { ...info, reference, ...when, state: moved ? "changed" : "confirmed" };
}

/** Untrusted mail becomes typed facts only. Resolve relative days at send time,
 * even on a later sync. Never supply a date, time or preparation by default. */
export function mailAppointment(input: Input): Appointment | null {
  if (!Number.isFinite(input.sent.getTime()) || !input.zone) return null;
  const body = input.text.slice(0, MAX_BODY_CHARS).split(quoted, 1)[0] ?? "";
  // An old subject ("Re: appointment confirmed today") isn't a new booking.
  if (!input.calendar && /^\s*(?:re|res|fw|fwd|enc)\s*:/i.test(input.subject)) {
    const reply = fold(body);
    if (![confirmed, changed, cancelled, deadline].some((rule) => rule.test(reply))) return null;
  }
  const text = fold(`${input.subject.slice(0, 500)} ${body}`).replace(
    /\b(?:https?:\/\/|www\.)\S+|(?<!\S)\S+@\S+/g,
    " ",
  );
  if (unsafe.test(text) || promotion.test(text)) return null;
  try {
    const result = input.calendar ? invitation(input.calendar, input, text) : fromMessage(input, text);
    if (result?.at && result.state !== "cancelled") {
      if (result.kind === "exam") result.prepHours = preparation(text);
      if (result.kind !== "deadline") result.leadMinutes = arrival(text);
    }
    return result;
  } catch (error) {
    if (error instanceof RangeError) return null; // Intl rejects an unknown time zone.
    throw error;
  }
}
