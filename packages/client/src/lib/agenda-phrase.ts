import type { AgendaTask, TaskRepeat } from "../api/types";
import { addDays } from "./calendar";
import { toYmd } from "./format";

/**
 * A task written as one says it ("ligar pro contador às 16h por 45 min #financeiro"), read as it is typed. No model:
 * the same words always mean the same, at once and offline, and each piece found is shown so the person can undo it.
 * Portuguese, English and Spanish; any other language reads English words and times in figures.
 */

export type PhraseKind = "day" | "time" | "length" | "repeat" | "priority" | "project" | "agent";
export interface PhraseMark {
  kind: PhraseKind;
  start: number;
  end: number;
  text: string;
}
export interface Phrase {
  title: string;
  /** The day said, or the first day of a repeat; null: none said. */
  day: string | null;
  /** Minutes from midnight. */
  time: number | null;
  minutes: number | null;
  repeat: Pick<TaskRepeat, "freq" | "interval" | "byWeekday" | "byMonthDay"> | null;
  priority: AgendaTask["priority"] | null;
  projectId: string | null;
  agentId: string | null;
  marks: PhraseMark[];
}
export interface PhraseContext {
  now: Date;
  language: string;
  projects?: { id: string; name: string }[];
  agents?: { id: string; name: string; handle?: string }[];
  /** Pieces the person said mean nothing here (`phraseKey`). */
  ignore?: ReadonlySet<string>;
}

export const phraseKey = (mark: Pick<PhraseMark, "kind" | "text">) => `${mark.kind}:${fold(mark.text)}`;

/** Lower case with no accents, letter by letter: a place in it is the same place in the text. */
const fold = (text: string) =>
  Array.from({ length: text.length }, (_, i) => {
    const c = text.charAt(i).normalize("NFD").charAt(0).toLowerCase();
    return c.length === 1 ? c : text.charAt(i);
  }).join("");

const WEEK = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

interface Words {
  weekdays: string[];
  months: string[];
  numbers: string[];
  /** Said before a day ("na sexta"). */
  before: string;
  /** What may follow a bare weekday that is a date and not an adjective ("segunda, às 9" and not "segunda via"). */
  after: string;
  today: string;
  tomorrow: string;
  afterTomorrow?: string;
  nextWeek: string;
  inDays: RegExp;
  inWeeks: RegExp;
  /** "dia 25", "the 25th". */
  monthDay: RegExp;
  /** "25 de dezembro", "December 25". */
  date: RegExp;
  /** `h`, `m`, `half`; a bare hour with nothing beside it is an afternoon one up to 6. */
  time: RegExp;
  /** "às", without which a bare number is no time; compared with its accent. */
  strictAt?: RegExp;
  noon: string;
  parts: [words: string, at: number][];
  pm: string;
  am: string;
  length: RegExp;
  bareLength: RegExp;
  hours: string;
  halfHour: string;
  every: {
    day: string;
    workday: string;
    week: string;
    month: string;
    year: string;
    /** Before weekdays: "toda", "every", "todos los". */
    each: string;
    and: string;
    plural: string;
    dayOfMonth: RegExp;
    interval: RegExp;
    units: [string, string, string, string];
  };
  high: string;
}

const PT: Words = {
  weekdays: ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"],
  months:
    "janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro".split("|"),
  numbers: "uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze".split("|"),
  before: "na proxima|no proximo|nesta|neste|proxima|proximo|ate|para a|para o|para|pra|pro|na|no",
  after: "as|a partir|ao|de manha|a tarde|de tarde|a noite|de noite|que vem|cedo|por|todo|toda",
  today: "(?:para |pra )?hoje",
  tomorrow: "(?:para |pra )?amanha",
  afterTomorrow: "depois de amanha",
  nextWeek: "(?:na )?(?:semana que vem|proxima semana)",
  inDays: /\b(?:em|daqui a) (\d{1,2}) dias?\b/,
  inWeeks: /\b(?:em|daqui a) (\d{1,2}) semanas?\b/,
  monthDay: /\b(?:no |para o |pro |ate o )?dia (\d{1,2})\b(?! ?(?:\/|de [a-z]))/,
  date: /\b(?:no |ate )?(?:dia )?(\d{1,2}) de (janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/,
  time: /\b(?:(?:as|a partir das|la pelas|ate as|a) )(\d{1,2}|uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)(?:(?::|h)(\d{2})|(h| horas?)?( e meia)?)?\b(?: horas\b)?/,
  strictAt: /^(?:às|à|a partir|lá|la|até)/i,
  noon: "(?:ao )?meio[- ]dia",
  parts: [
    ["(?:de|pela|a) manha|cedo", 9 * 60],
    ["(?:de|a) tarde", 14 * 60],
    ["(?:de|a) noite", 19 * 60],
  ],
  pm: "da tarde|da noite",
  am: "da manha|da madrugada",
  length: /\b(?:por|durante) (?:(\d{1,3}) ?(?:min(?:utos?)?|m)|(\d{1,2}|uma|duas|tres) ?h(?:oras?)?(?: ?e? ?(\d{2}|meia))?)\b/,
  bareLength: /\b(\d{1,3}) ?min(?:utos?)?\b/,
  hours: "horas?",
  halfHour: "(?:por )?meia hora",
  every: {
    day: "todo (?:o )?dia|todos os dias|diariamente|cada dia",
    workday: "(?:todo |todos os |nos )?dias? ute?is|todo dia util",
    week: "toda (?:a )?semana|todas as semanas|semanalmente",
    month: "todo (?:o )?mes|todos os meses|mensalmente",
    year: "todo (?:o )?ano|todos os anos|anualmente",
    each: "tod[ao]s? (?:as? |os? )?|cada ",
    and: "(?:,? e |, ?)",
    plural: "s?(?:-feiras?)?",
    dayOfMonth: /\b(?:todo|cada) dia (\d{1,2})\b/,
    interval: /\ba cada (\d{1,2}|duas|dois|tres) (dias?|semanas?|mes(?:es)?|anos?)\b/,
    units: ["dia", "semana", "mes", "ano"],
  },
  high: "urgente|prioridade alta|alta prioridade",
};

const EN: Words = {
  weekdays: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
  months: "january|february|march|april|may|june|july|august|september|october|november|december".split("|"),
  numbers: "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve".split("|"),
  before: "on|this|next|by|for|until",
  after: "at|from|morning|afternoon|evening|night|by|for",
  today: "(?:for )?today|tonight",
  tomorrow: "(?:for )?tomorrow",
  nextWeek: "next week",
  inDays: /\bin (\d{1,2}) days?\b/,
  inWeeks: /\bin (\d{1,2}) weeks?\b/,
  monthDay: /\b(?:on |by )?the (\d{1,2})(?:st|nd|rd|th)\b/,
  date: /\b(?:on |by )?(january|february|march|april|may|june|july|august|september|october|november|december) (\d{1,2})(?:st|nd|rd|th)?\b/,
  time: /\b(?:(?:at|from|by) (\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?::(\d{2}))?(?: ?([ap])\.?m\b\.?)?|(\d{1,2})(?::(\d{2}))? ?([ap])\.?m\b\.?)/,
  noon: "(?:at )?noon",
  parts: [
    ["(?:in the |this )?morning", 9 * 60],
    ["(?:in the |this )?afternoon", 14 * 60],
    ["tonight|(?:in the |this )?evening", 19 * 60],
  ],
  pm: "in the afternoon|in the evening",
  am: "in the morning",
  length: /\bfor (?:(\d{1,3}) ?(?:min(?:ute)?s?|m)|(\d{1,2}|an|one|two|three) ?h(?:(?:ou)?rs?)?(?: (?:and )?(?:a )?(\d{2}|half))?)\b/,
  bareLength: /\b(\d{1,3}) ?min(?:ute)?s?\b/,
  hours: "hours?",
  halfHour: "(?:for )?half an hour",
  every: {
    day: "every ?day|daily|each day",
    workday: "every (?:weekday|workday|work day)|(?:on )?weekdays",
    week: "every week|weekly",
    month: "every month|monthly",
    year: "every year|yearly",
    each: "every |each ",
    and: "(?:,? and |, ?)",
    plural: "s?",
    dayOfMonth: /\bevery (\d{1,2})(?:st|nd|rd|th)\b/,
    interval: /\bevery (\d{1,2}|two|three) (days?|weeks?|months?|years?)\b/,
    units: ["day", "week", "month", "year"],
  },
  high: "urgent|high priority",
};

const ES: Words = {
  weekdays: ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"],
  months: "enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre".split("|"),
  numbers: "una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce".split("|"),
  before: "el proximo|este|proximo|hasta el|para el|el",
  after: "a las|desde|por la|que viene|al",
  today: "(?:para )?hoy",
  tomorrow: "(?:para )?manana",
  afterTomorrow: "pasado manana",
  nextWeek: "(?:la )?(?:semana que viene|proxima semana)",
  inDays: /\ben (\d{1,2}) dias?\b/,
  inWeeks: /\ben (\d{1,2}) semanas?\b/,
  monthDay: /\b(?:para )?el (?:dia )?(\d{1,2})\b(?! ?(?:\/|de [a-z]))/,
  date: /\b(?:el )?(?:dia )?(\d{1,2}) de (enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/,
  time: /\b(?:a las?|desde las?|hasta las?) (\d{1,2}|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)(?:(?::|h)(\d{2})|(h| horas?)?( y media)?)?\b/,
  noon: "al mediodia",
  parts: [
    ["por la manana|temprano", 9 * 60],
    ["por la tarde", 14 * 60],
    ["por la noche", 19 * 60],
  ],
  pm: "de la tarde|de la noche",
  am: "de la manana",
  length: /\b(?:por|durante) (?:(\d{1,3}) ?(?:min(?:utos?)?|m)|(\d{1,2}|una|dos|tres) ?h(?:oras?)?(?: ?y? ?(\d{2}|media))?)\b/,
  bareLength: /\b(\d{1,3}) ?min(?:utos?)?\b/,
  hours: "horas?",
  halfHour: "(?:por )?media hora",
  every: {
    day: "todos los dias|cada dia|diariamente",
    workday: "(?:todos los |en )?dias (?:laborables|habiles)",
    week: "cada semana|todas las semanas|semanalmente",
    month: "cada mes|todos los meses|mensualmente",
    year: "cada ano|todos los anos|anualmente",
    each: "todos los |cada ",
    and: "(?:,? y |, ?)",
    plural: "s?",
    dayOfMonth: /\b(?:cada|todos los) dias? (\d{1,2})\b/,
    interval: /\bcada (\d{1,2}|dos|tres) (dias?|semanas?|mes(?:es)?|anos?)\b/,
    units: ["dia", "semana", "mes", "ano"],
  },
  high: "urgente|prioridad alta|alta prioridad",
};

const wordsOf = (language: string) => (language.startsWith("pt") ? PT : language.startsWith("es") ? ES : EN);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FILL = "\u0001";

export function readPhrase(text: string, ctx: PhraseContext): Phrase {
  const w = wordsOf(ctx.language);
  const marks: PhraseMark[] = [];
  let rest = fold(text);
  const p: Omit<Phrase, "title" | "marks"> = {
    day: null,
    time: null,
    minutes: null,
    repeat: null,
    priority: null,
    projectId: null,
    agentId: null,
  };
  /** Takes the first `re` in what is left, unless the person said it means nothing; `use` false leaves it there. */
  const take = (kind: PhraseKind, re: RegExp, use: (m: RegExpExecArray) => boolean | void): boolean => {
    if (kind !== "agent" && marks.some((m) => m.kind === kind)) return false;
    const all = new RegExp(re.source, `${re.flags.replace("g", "")}g`);
    for (let m = all.exec(rest); m; m = all.exec(rest)) {
      if (!m[0]) break;
      const [start, end] = [m.index, m.index + m[0].length];
      const mark = { kind, start, end, text: text.slice(start, end) };
      if (ctx.ignore?.has(phraseKey(mark)) || use(m) === false) continue;
      marks.push(mark);
      rest = rest.slice(0, start) + FILL.repeat(end - start) + rest.slice(end);
      return true;
    }
    return false;
  };
  const b = (source: string) => new RegExp(`\\b(?:${source})\\b`);
  const num = (s: string | undefined) => {
    if (!s) return 0;
    const n = Number(s);
    if (!Number.isNaN(n)) return n;
    return w.numbers.indexOf(s) + 1 || { an: 1, dois: 2, two: 2, dos: 2 }[s] || 0;
  };
  const today = ctx.now;
  const weekday = `(${w.weekdays.join("|")})`;

  // Projects and agents by name, the longest first ("#casa nova" before "#casa").
  const named = (list: { id: string; names: string[] }[]) =>
    list
      .flatMap(({ id, names }) => names.filter(Boolean).map((name) => ({ id, name: fold(name) })))
      .sort((x, y) => y.name.length - x.name.length);
  const sign = (kind: "project" | "agent", mark: string, list: { id: string; name: string }[]) => {
    for (const { id, name } of list) {
      const forms = [...new Set([name, name.replace(/\s+/g, ""), name.replace(/\s+/g, "-")])].map(escapeRe);
      const found = take(kind, new RegExp(`${mark}(?:${forms.join("|")})(?![a-z0-9])`), () => {
        if (kind === "project") p.projectId = id;
        else p.agentId = id;
      });
      if (found) return;
    }
  };
  sign("project", "#", named((ctx.projects ?? []).map((x) => ({ id: x.id, names: [x.name] }))));
  sign("agent", "@", named((ctx.agents ?? []).map((x) => ({ id: x.id, names: [x.handle ?? "", x.name] }))));

  // Repeats first: "toda sexta" is not "sexta".
  const e = w.every;
  const repeat = (r: NonNullable<Phrase["repeat"]>) => {
    p.repeat = r;
  };
  take("repeat", e.interval, (m) => {
    const interval = num(m[1]);
    const unit = e.units.findIndex((u) => m[2]?.startsWith(u));
    const freq = (["daily", "weekly", "monthly", "yearly"] as const)[unit];
    if (!freq || interval < 1) return false;
    repeat({ freq, interval });
  });
  take("repeat", e.dayOfMonth, (m) => {
    const day = Number(m[1]);
    if (day < 1 || day > 31) return false;
    repeat({ freq: "monthly", byMonthDay: [day] });
  });
  take("repeat", b(e.workday), () => repeat({ freq: "weekly", byWeekday: ["MO", "TU", "WE", "TH", "FR"] }));
  take(
    "repeat",
    new RegExp(`\\b(?:${e.each})(${weekday}${e.plural}(?:${e.and}${weekday}${e.plural})*)\\b`),
    (m) => {
      const said = new Set((m[1]?.match(new RegExp(w.weekdays.join("|"), "g")) ?? []).map((d) => w.weekdays.indexOf(d)));
      repeat({ freq: "weekly", byWeekday: WEEK.filter((_, i) => said.has(i)) });
    },
  );
  take("repeat", b(e.day), () => repeat({ freq: "daily" }));
  take("repeat", b(e.week), () => repeat({ freq: "weekly" }));
  take("repeat", b(e.month), () => repeat({ freq: "monthly" }));
  take("repeat", b(e.year), () => repeat({ freq: "yearly" }));

  // How long, before the time: "por 2h" is not two o'clock.
  const length = (minutes: number) => {
    if (minutes < 5 || minutes > 12 * 60) return false;
    p.minutes = minutes;
  };
  take("length", w.length, (m) => {
    if (m[1]) return length(Number(m[1]));
    const extra = m[3] ? (/\d/.test(m[3]) ? Number(m[3]) : 30) : 0;
    return length(num(m[2]) * 60 + extra);
  });
  take("length", b(w.halfHour), () => length(30));
  take("length", w.bareLength, (m) => length(Number(m[1])));

  // The time. "às 3 da tarde", "at 3pm", "15h30", "15:30".
  const clock = (hour: number, minute: number, half: "am" | "pm" | null, exact: boolean) => {
    if (hour > 23 || minute > 59) return false;
    let h = hour;
    if (half === "pm" && h < 12) h += 12;
    else if (half === "am" && h === 12) h = 0;
    // "às 4", with nothing else said: nobody plans a call for four in the morning.
    else if (!half && !exact && h >= 1 && h <= 6) h += 12;
    p.time = h * 60 + minute;
  };
  const halfOf = (word: string | undefined) =>
    !word ? null : new RegExp(`^(?:${w.pm})$`).test(word) ? ("pm" as const) : ("am" as const);
  const spoken = new RegExp(`${w.time.source}(?: (${w.pm}|${w.am})\\b)?`);
  take("time", spoken, (m) => {
    if (w === EN) {
      const half = (m[3] ?? m[6]) === "p" ? "pm" : (m[3] ?? m[6]) === "a" ? "am" : halfOf(m[7]);
      return clock(num(m[1] ?? m[4]), Number(m[2] ?? m[5] ?? 0), half, Boolean(m[2] ?? m[5]));
    }
    const half = halfOf(m[5]);
    const exact = Boolean(m[2] || m[3]?.startsWith("h"));
    // "revisar as 5 planilhas" is no time: only the accent, an "h" or a part of the day makes a bare number one.
    if (w.strictAt && !exact && !half && !w.strictAt.test(text.slice(m.index))) {
      if (rest.slice(m.index + m[0].length).trim()) return false;
    }
    return clock(num(m[1]), m[4] ? 30 : Number(m[2] ?? 0), half, exact);
  });
  take("time", new RegExp(`\\b(\\d{1,2}):(\\d{2})\\b(?: (${w.pm}|${w.am})\\b)?`), (m) =>
    clock(Number(m[1]), Number(m[2]), halfOf(m[3]), true),
  );
  if (w !== EN) take("time", /\b(\d{1,2})h(\d{2})?\b/, (m) => clock(Number(m[1]), Number(m[2] ?? 0), null, true));
  take("time", b(w.noon), () => clock(12, 0, null, true));

  // The day.
  const on = (d: Date) => {
    p.day = toYmd(d);
  };
  const monthDate = (day: number, month: number) => {
    let d = new Date(today.getFullYear(), month, day);
    if (d.getMonth() !== month || d.getDate() !== day) return false;
    if (toYmd(d) < toYmd(today)) d = new Date(today.getFullYear() + 1, month, day);
    on(d);
  };
  if (w.afterTomorrow) take("day", b(w.afterTomorrow), () => on(addDays(today, 2)));
  take("day", w.date, (m) => {
    const byName = Number.isNaN(Number(m[1]));
    return monthDate(Number(byName ? m[2] : m[1]), w.months.indexOf((byName ? m[1] : m[2]) ?? ""));
  });
  // 25/12, the way the language writes it (12/25 only in English).
  take("day", /\b(\d{1,2})\/(\d{1,2})\b/, (m) => {
    const [x, y] = [Number(m[1]), Number(m[2])];
    return ctx.language === "en" || ctx.language === "en-US" ? monthDate(y, x - 1) : monthDate(x, y - 1);
  });
  take("day", w.inDays, (m) => on(addDays(today, Number(m[1]))));
  take("day", w.inWeeks, (m) => on(addDays(today, Number(m[1]) * 7)));
  take("day", b(w.nextWeek), () => on(addDays(today, ((8 - today.getDay()) % 7 || 7))));
  take("day", w.monthDay, (m) => {
    const day = Number(m[1]);
    for (let i = 0; i < 12; i++) {
      const d = new Date(today.getFullYear(), today.getMonth() + i, day);
      if (day >= 1 && d.getDate() === day && toYmd(d) >= toYmd(today)) return on(d);
    }
    return false;
  });
  const nextWeekday = (name: string | undefined) => {
    const i = w.weekdays.indexOf(name ?? "");
    // Said on that very day, it is the next one: today is said "today".
    on(addDays(today, (i - today.getDay() + 7) % 7 || 7));
  };
  take("day", new RegExp(`\\b(?:${w.before}) ${weekday}(?:-feira)?(?: que vem| que viene)?\\b`), (m) =>
    nextWeekday(m[1]),
  );
  take("day", new RegExp(`\\b${weekday}-feira\\b`), (m) => nextWeekday(m[1]));
  // A bare one is a day where a date would be; "segunda via" is not.
  take("day", new RegExp(`\\b${weekday}\\b(?=\\s*(?:$|[,.;${FILL}]|(?:${w.after})\\b))`), (m) => nextWeekday(m[1]));
  if (w === EN) take("day", new RegExp(`\\b${weekday}\\b`), (m) => nextWeekday(m[1]));
  take("day", b(w.today), (m) => {
    on(today);
    if (m[0].includes("tonight") && p.time === null) p.time = 19 * 60;
  });
  // In Spanish "la mañana" is the morning.
  take("day", new RegExp(`\\b(?:${w.tomorrow})\\b`), (m) =>
    / la $/.test(rest.slice(0, m.index).slice(-4)) ? false : on(addDays(today, 1)),
  );
  // A part of the day is a time only beside a day: "café da manhã" is breakfast.
  if (p.day && p.time === null)
    for (const [source, at] of w.parts)
      take("time", b(source), () => {
        p.time = at;
      });

  take("priority", new RegExp(`(?:^|\\s)!{1,3}(?=\\s|$)|\\b(?:${w.high})\\b`), () => {
    p.priority = "high";
  });

  if (p.repeat && !p.day) p.day = firstDay(p.repeat, today);
  marks.sort((x, y) => x.start - y.start);
  return { ...p, title: titleOf(text, marks), marks };
}

function titleOf(text: string, marks: PhraseMark[]) {
  let out = "";
  let at = 0;
  for (const m of marks) {
    out += `${text.slice(at, m.start)} `;
    at = m.end;
  }
  out = (out + text.slice(at))
    .replace(/\s+/g, " ")
    .replace(/ ([,.;:])/g, "$1")
    .replace(/^[\s,.;:]+|[\s,;:]+$/g, "");
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/** The first day a repeat falls on, today included. */
export function firstDay(repeat: NonNullable<Phrase["repeat"]>, today: Date): string {
  for (let i = 0; i < 62; i++) {
    const d = addDays(today, i);
    if (repeat.byWeekday?.length && !repeat.byWeekday.includes(WEEK[d.getDay()] as string)) continue;
    if (repeat.byMonthDay?.length && !repeat.byMonthDay.includes(d.getDate())) continue;
    return toYmd(d);
  }
  return toYmd(today);
}

/** The text with another time in place of the one it says ("Usar 14:15"). */
export function phraseAt(text: string, phrase: Phrase, minutes: number, language: string) {
  const mark = phrase.marks.find((m) => m.kind === "time");
  const time = `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
  const said = language.startsWith("pt") ? `às ${time}` : language.startsWith("es") ? `a las ${time}` : time;
  if (mark) return text.slice(0, mark.start) + said + text.slice(mark.end);
  return `${text.trimEnd()} ${said}`;
}
