/**
 * The work on a card in Gestão, drawn as the conversation drew it (docs/adr/doug-0200-the-card-looks-like-the-chat.md).
 * A card's description is plain text, read by people, by agents and by the approval portal's bridge; this is the one
 * shape that text takes when it holds a script, a carousel, a hook or a caption (`sheet*`, the writers), and the
 * reader that turns it back into the parts a live block draws (`readCardSheet`). The text is the only source: a word
 * fixed on the card changes what is drawn, and nothing else is kept beside it. Pure functions, no Node or DOM.
 */

import type { BlockViewPart } from "./spec";
import { compileBlock, parseBlockSpec, splitSupport, viewBlock } from "./spec";

/** A piece of a card's sheet: a part drawn as in a block, or words the app's own Markdown draws. */
export type SheetPiece = { key: string; part: BlockViewPart } | { key: string; source: string };

// ---------- writing ----------

const line = (text: string) => text.replace(/\s+/g, " ").trim();
/** Words that keep their line breaks, with no blank line: a blank line ends a scene. */
const snug = (text: string) =>
  text
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean)
    .join("\n");
/** Words inside a bold line: their own asterisks would end it. */
const bare = (text: string) => line(text).replace(/\*\*/g, "");
const label = (word: string, text: string) => (text.trim() ? [`${word}: ${line(text)}`] : []);

export const sheetHead = (text: string) => `### ${bare(text)}`;
/** A caption, a translation, any text to paste as it is. */
export const sheetCopy = (title: string, text: string) => `${sheetHead(title)}\n${text.trim()}`;
export const sheetHook = (title: string, text: string) => {
  const { main, support } = splitSupport(text);
  return [sheetHead(title), `**${bare(main)}**`, ...(support ? [line(support)] : [])].join("\n");
};
/** A title over facts, a list or links. */
export const sheetGroup = (title: string, lines: readonly string[]) => [`## ${bare(title)}`, ...lines].join("\n");
/** Ends a section, so loose words after a text to paste never join it. */
export const SHEET_RULE = "---";
export const sheetNote = (text: string) => `_${line(text).replace(/_/g, " ")}_`;

export interface SheetBeat {
  time: string;
  stage: string;
  text: string;
  note: string;
  screen: string;
  /** What a cut's review asked of this scene; empty: nothing. */
  cut: string;
}
/** A script, a scene to a paragraph: when and what it is, what is said (its translation under it), the shot, the words on screen. */
export const sheetScript = (
  title: string,
  how: { pace: string; style: string },
  beats: readonly SheetBeat[],
  w: { pace: string; style: string; note: string; screen: string; cut: string },
) => {
  const lead = [...label(w.pace, how.pace), ...label(w.style, how.style)].join("\n");
  const scenes = beats.map((b) =>
    [
      `**[${line(b.time).replace(/[[\]]/g, "")}]${b.stage.trim() ? ` ${bare(b.stage)}` : ""}**`,
      ...(b.text.trim() ? [snug(b.text)] : []),
      ...label(w.note, b.note),
      ...label(w.screen, b.screen),
      ...label(w.cut, b.cut),
    ].join("\n"),
  );
  return [lead ? `${sheetHead(title)}\n${lead}` : sheetHead(title), ...scenes].join("\n\n");
};

export interface SheetSlide {
  tag: string;
  title: string;
  text: string;
  art: string;
  /** The words of its button, when the piece has one. */
  cta?: string;
}
/** A carousel's slides, or the one piece of a static post. */
export const sheetSlides = (title: string, slides: readonly SheetSlide[], w: { art: string; cta: string }) =>
  [
    sheetHead(title),
    ...slides.map((s, i) =>
      [
        `**${String(i + 1).padStart(2, "0")}${s.tag.trim() ? ` [${bare(s.tag).replace(/[[\]]/g, "")}]` : ""} ${bare(s.title)}`.trimEnd() +
          "**",
        ...(s.text.trim() ? [snug(s.text)] : []),
        ...label(w.cta, s.cta ?? ""),
        ...label(w.art, s.art),
      ].join("\n"),
    ),
  ].join("\n\n");

/** A sheet's words with none of its marks, for a line that only previews it. */
export const sheetPlain = (text: string) =>
  text
    .replace(/^#{1,6} /gm, "")
    .replace(/\*\*/g, "")
    .replace(/^_(.+)_$/gm, "$1");

// ---------- reading ----------

/** The line a card carries to say which block its work came from, and the block's id in it. */
export const sheetTag = (id: string) => `[Bloco: ${id}]`;
const TAG_LINE = /^[ \t]*\[Bloco: ([0-9a-f-]{8,40})\][ \t]*$/gim;
const TAG_SPLIT = /^[ \t]*\[Bloco: [0-9a-f-]{8,40}\][ \t]*$/im;
/** Only a line of its own ends the work. A person may also cite the block inside a sentence. */
export function afterSheetTag(text: string, id: string): string | undefined {
  for (const match of text.matchAll(TAG_LINE)) {
    if (match[1] === id) return text.slice(match.index + match[0].length).trim();
  }
  return undefined;
}

/** A card's words without that line, which is for the server and the agents. */
export const withoutSheetTag = (text: string) =>
  text.includes("[Bloco:")
    ? text
        .replace(TAG_LINE, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    : text;

const clock = String.raw`\d{1,3}(?::\d{2})?(?:[.,]\d)?`;
/** A moment or a stretch of a video: "00-03", "0:05", "00-08s", "0 a 3 s". */
const SPAN = String.raw`${clock}(?:\s*(?:s|seg))?(?:\s*(?:-|–|—|a|to)\s*${clock}(?:\s*(?:s|seg))?)?`;
const BEAT = /^\*\*\[([^\][]{1,40})\]\s*(.*?)\*\*$/;
/** A scene as one line, the way cards were written before this shape: `[00-08s] (Gancho) fala | Nota: … | Tela: …`. */
const LINE_BEAT = new RegExp(String.raw`^(?:\d{1,2}[.)]\s*)?\[(${SPAN})\]\s*(?:\(([^()]{1,60})\)\s+(?=\S))?(.*)$`, "i");
const SCENE_BEAT = new RegExp(
  String.raw`^\*{0,2}((?:cena|scene|escena|take)\s*\d{1,2})\s*[(\[·:|-]+\s*(${SPAN})(?:\s*[)\]])?\s*(?:[|·:–-]+\s*(.*?))?\*{0,2}$`,
  "i",
);
const SPOKEN_BEAT = new RegExp(String.raw`^(${clock}\s*(?:-|–|—|a|to)\s*${clock}\s*(?:s|seg))\s*·\s*(.+)$`, "i");
/** A scene with a number and no time: "**BLOCO 1**", "CENA 2: A casa". */
const NUMBERED_BEAT =
  /^\*{0,2}(?:bloco|block|cena|scene|escena|take)\s*(\d{1,2})\s*(?:[|·:–-]+\s*([^*]{0,80}))?\*{0,2}$/i;
const SLIDE = /^\*\*(\d{2})(?: \[([^\][]*)\])?(?: (.*?))?\*\*$/;
const LINE_SLIDE = /^(\d{2})(?: \[([^\][]{1,60})\])? (\S.*)$/;

const NOTE = /^(?:nota|note|dire[cç][aã]o|direction|take|cena|visual|imagem|c[aâ]mera|toma)\s*:\s*(.*)$/i;
const SCREEN = /^(?:tela|screen|letreiro|texto na tela|lettering|pantalla)\s*:\s*(.*)$/i;
const CUT = /^(?:corte|cut)\s*:\s*(.*)$/i;
const ART = /^(?:arte|art)\s*:\s*(.*)$/i;
const CTA = /^(?:chamada|cta|call to action|call|bot[aã]o|button)\s*:\s*(.*)$/i;
const SPEECH = /^(?:fala|voz|voice|locu[cç][aã]o|narra[cç][aã]o|texto)\s*(?:\(([^)]*)\))?\s*:\s*(.*)$/i;
const PACE = /^(?:ritmo|pace)\s*:\s*(.*)$/i;
const STYLE = /^(?:estilo|style)\s*:\s*(.*)$/i;
const TAGS = /^tags\s*:\s*(\S.*)$/i;
const HOOK_LINE = /^((?:gancho|hook)(?:\s*\(.{1,80}?\))?)\s*:\s*(\S.*)$/i;
const FIELD = /^(?:[-•·]\s*)?([^:*[\]#|]{2,60}):\s+(\S.*)$/;
const BULLET = /^[-•·]\s+(\S.*)$/;
/** What cards written before this shape called their sections, alone on a line. */
const OLD_HEAD =
  /^(legenda|caption|l[aâ]minas|slides|pe[cç]a|piece|an[uú]ncio|ad|cronograma|schedule|ideias escolhidas|chosen ideas)\s*:$/i;
/** A section whose words are there to be pasted, by what its title says. */
const PASTED = /legenda|caption|tradu|translat|locu|\bcopy\b|coment|comment|headline|t[ií]tulo|\bcta\b/i;
const HOOK_TITLE = /^(?:gancho|hook)(?!s)/i;
const bulleted = (rows: readonly string[]) => rows.some((x) => /^(?:[-•·]|[a-z\d][.)])\s/i.test(x));
const MARKED = /\]\(|\*\*|https?:\/\//;

interface Section {
  title: string;
  /** Its title is in this module's own shape, so its words are what the writers above put there. */
  ours: boolean;
  /** Its title is one a block's card had before this shape. */
  old?: boolean;
  lines: string[];
}

/** A title typed in capitals on a line of its own, as agents write them in plain text. */
function shouted(text: string): string | null {
  const t = text.replace(/^\*\*(.*)\*\*$/, "$1").trim();
  const open = t.replace(/\([^)]*\)?/g, "").trim();
  if (t.length > 160 || open.length > 90 || /^[#@[(-]/.test(t) || /https?:/.test(t)) return null;
  if ((open.match(/\p{Lu}/gu)?.length ?? 0) < 5 || /\p{Ll}/u.test(open) || /[.!?]$/.test(open)) return null;
  return t.replace(/\s*:$/, "");
}

type Found = { time: string; stage: string; text: string; exact?: boolean };
function beatAt(text: string): Found | null {
  const own = BEAT.exec(text);
  if (own && /\d/.test(own[1] ?? "")) return { time: own[1] ?? "", stage: own[2] ?? "", text: "", exact: true };
  const inline = LINE_BEAT.exec(text);
  if (inline) return { time: inline[1] ?? "", stage: inline[2] ?? "", text: inline[3] ?? "" };
  const scene = SCENE_BEAT.exec(text);
  if (scene) return { time: scene[2] ?? "", stage: scene[3] || (scene[1] ?? ""), text: "" };
  const spoken = SPOKEN_BEAT.exec(text);
  if (spoken) return { time: spoken[1] ?? "", stage: "", text: spoken[2] ?? "" };
  const numbered = NUMBERED_BEAT.exec(text);
  return numbered ? { time: numbered[1] ?? "", stage: (numbered[2] ?? "").trim(), text: "" } : null;
}

/** `written`: the part of a card a block wrote, where a line in capitals belongs to the text it is in. */
function sectionsOf(text: string, written: boolean): Section[] {
  const out: Section[] = [{ title: "", ours: false, lines: [] }];
  const lines = text.split("\n").map((x) => x.trimEnd());
  let nextNonEmptyIdx = -1;
  const open = (section: Omit<Section, "lines">) => out.push({ ...section, lines: [] });
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    const x = raw.trim();
    const free = i === 0 || !lines[i - 1]?.trim();
    if (/^-{3,}$/.test(x)) {
      open({ title: "", ours: false });
      continue;
    }
    const own = /^###\s+(\S.*)$/.exec(x);
    if (own) {
      open({ title: own[1] ?? "", ours: true });
      continue;
    }
    const head = /^#{1,2}\s+(\S.*)$/.exec(x) ?? /^####+\s+(\S.*)$/.exec(x);
    if (head) {
      open({ title: head[1] ?? "", ours: false });
      continue;
    }
    const here = out.at(-1);
    // Before this shape a card's caption came first, with the block's tags and hook right under it.
    if (free && here?.old && PASTED.test(here.title) && (TAGS.test(x) || HOOK_LINE.test(x))) {
      open({ title: "", ours: false });
    }
    // Words to paste may hold a line in capitals or one that ends in a colon: those open nothing.
    if (x && free && !beatAt(x) && !(here?.ours && !here.old)) {
      let isOldHead = OLD_HEAD.test(x);
      if (!isOldHead && x.endsWith(":")) {
        if (nextNonEmptyIdx <= i) {
          nextNonEmptyIdx = i + 1;
          while (nextNonEmptyIdx < lines.length && !lines[nextNonEmptyIdx]?.trim()) nextNonEmptyIdx++;
        }
        const next = nextNonEmptyIdx < lines.length ? (lines[nextNonEmptyIdx] as string).trim() : undefined;
        isOldHead = next !== undefined && (LINE_BEAT.test(next) || LINE_SLIDE.test(next));
      }
      if (isOldHead) {
        open({ title: x.slice(0, -1).trim(), ours: true, old: true });
        continue;
      }
      const loud = written && here?.old ? null : shouted(x);
      if (loud) {
        open({ title: loud, ours: false });
        continue;
      }
    }
    out.at(-1)?.lines.push(raw);
  }
  return out;
}

/** The parts' own words (buttons, modes) in a language, taken from blocks of one line so they are the chat's. */
const shells = new Map<string, Record<"timeline" | "slides" | "copy" | "poster", BlockViewPart>>();
function shellOf(locale: string) {
  const kept = shells.get(locale);
  if (kept) return kept;
  const spec = parseBlockSpec({
    parts: [
      { type: "timeline", items: [{ time: "1", text: "x" }] },
      { type: "slides", items: [{ title: "x" }] },
      { type: "copy", text: "x" },
      { type: "poster", title: "x", art: "x" },
    ],
  });
  const [timeline, slides, copy, poster] = viewBlock(compileBlock(spec), {}, { locale, thousand: "k" }).parts;
  const made = { timeline, slides, copy, poster } as Record<"timeline" | "slides" | "copy" | "poster", BlockViewPart>;
  shells.set(locale, made);
  return made;
}

/** A script's old title kept how it is shot in its last brackets: "Roteiro (Ritmo · Estilo)" is the title and that line. */
function unfolded(title: string): [string, string] {
  if (!title.endsWith(")")) return [title, ""];
  let deep = 0;
  for (let i = title.length - 1; i >= 0; i--) {
    if (title[i] === ")") deep++;
    else if (title[i] === "(" && --deep === 0) return [title.slice(0, i).trim(), title.slice(i + 1, -1).trim()];
  }
  return [title, ""];
}

/** Lines that follow a scene's or a slide's first, until the next one; what comes after it all is `rest`. */
function grouped<T>(lines: string[], open: (line: string) => T | null, belongs: (line: string) => boolean) {
  const lead: string[] = [];
  const items: { head: T; body: string[] }[] = [];
  const rest: string[] = [];
  let gap = false;
  for (const raw of lines) {
    const x = raw.trim();
    const head = x ? open(x) : null;
    if (head) {
      // Words between two scenes stay with the one before them.
      items.at(-1)?.body.push(...rest.splice(0));
      items.push({ head, body: [] });
      gap = false;
    } else if (!items.length) lead.push(raw);
    else if (!x) {
      gap = true;
      if (rest.length) rest.push("");
    } else if (rest.length || (gap && !belongs(x))) rest.push(raw);
    else {
      items.at(-1)?.body.push(x);
      gap = false;
    }
  }
  return { lead, items, rest };
}

/** A line without the marks agents put around a scene's labels: a bullet, a quote, bold on the label. */
const plainLine = (x: string) =>
  x
    .trim()
    .replace(/^(?:[-•>]\s+)+/, "")
    .replace(/^\*\*([^*]{1,40}:)\*\*\s*/, "$1 ");
/** Which clip a scene uses, as editors write it: "Vídeo 3, de 8 a 12 s: corredor longo". */
const CLIP = /^(?:v[ií]deo|clip[e]?)\s+\d{1,2}\b[^:]{0,40}:\s*\S/i;
const labelled = (x: string) => {
  const bareLine = plainLine(x);
  return [NOTE, SCREEN, CUT, SPEECH, ART, CTA, CLIP].some((r) => r.test(bareLine));
};

function isWsChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  return code >= 0xa0 && /\s/.test(text[index] ?? "");
}

function isWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/** Linear-time time range normalizer: strips trailing `s`/`seg` and collapses dash/`a`/`to` separators to `-`. */
function normalizeTimeRange(raw: string): string {
  let end = raw.length;
  if (
    end >= 3 &&
    (raw.charCodeAt(end - 3) === 115 || raw.charCodeAt(end - 3) === 83) &&
    (raw.charCodeAt(end - 2) === 101 || raw.charCodeAt(end - 2) === 69) &&
    (raw.charCodeAt(end - 1) === 103 || raw.charCodeAt(end - 1) === 71)
  ) {
    end -= 3;
    while (end > 0 && isWsChar(raw, end - 1)) end--;
  } else if (end >= 1 && (raw.charCodeAt(end - 1) === 115 || raw.charCodeAt(end - 1) === 83)) {
    end -= 1;
    while (end > 0 && isWsChar(raw, end - 1)) end--;
  }

  let out = "";
  let chunkStart = 0;
  let i = 0;
  while (i < end) {
    let j = i;
    while (j < end && isWsChar(raw, j)) j++;
    if (j >= end) break;
    const c = raw.charCodeAt(j);
    let tokLen = 0;
    if (c === 45 || c === 0x2013 || c === 0x2014) {
      tokLen = 1;
    } else if (
      c === 97 && // 'a'
      (j === 0 || !isWordCode(raw.charCodeAt(j - 1))) &&
      (j + 1 >= end || !isWordCode(raw.charCodeAt(j + 1)))
    ) {
      tokLen = 1;
    } else if (
      c === 116 && // 't'
      j + 1 < end &&
      raw.charCodeAt(j + 1) === 111 && // 'o'
      (j === 0 || !isWordCode(raw.charCodeAt(j - 1))) &&
      (j + 2 >= end || !isWordCode(raw.charCodeAt(j + 2)))
    ) {
      tokLen = 2;
    }
    if (tokLen > 0) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      out += "-";
      let k = j + tokLen;
      while (k < end && isWsChar(raw, k)) k++;
      i = k;
      chunkStart = k;
    } else {
      i = j + 1;
    }
  }
  if (chunkStart === 0) return end === raw.length ? raw : raw.slice(0, end);
  if (chunkStart < end) out += raw.slice(chunkStart, end);
  return out;
}

function beatOf(found: Found, body: string[]) {
  const said: string[] = [];
  const notes: string[] = [];
  const screens: string[] = [];
  let cut = "";
  // The old one-line scene keeps its shot and its words on screen after bars.
  const [first = "", ...bars] = found.text.split(/\s\|\s(?=(?:nota|note|tela|screen|corte|cut)\s*:)/i);
  if (first.trim()) said.push(first.trim().replace(/^"(.*)"$/, "$1"));
  let last = said;
  for (const raw of [...bars, ...body]) {
    const x = plainLine(raw);
    if (!x) continue;
    const speech = SPEECH.exec(x);
    const note = NOTE.exec(x);
    const screen = SCREEN.exec(x);
    const asked = CUT.exec(x);
    if (asked) cut = asked[1] ?? "";
    else if (note) {
      last = notes;
      notes.push(note[1] ?? "");
    } else if (screen) {
      last = screens;
      screens.push(screen[1] ?? "");
    } else if (speech) {
      last = said;
      said.push(/\bpt\b|portug/i.test(speech[1] ?? "") ? `PT: ${speech[2]}` : (speech[2] ?? ""));
    } else if (CLIP.test(x)) {
      last = notes;
      notes.push(x);
    } else last.push(x);
  }
  return {
    // Our own heading keeps the time as the chat showed it; one an agent typed is brought to the same shape.
    time: found.exact ? found.time : normalizeTimeRange(found.time),
    stage: found.stage.trim(),
    text: said.filter(Boolean).join("\n"),
    note: [...notes, ...(cut ? [cut] : [])].filter(Boolean).join("\n"),
    screen: screens.filter(Boolean).join(" · "),
    flagged: Boolean(cut),
    flagNote: cut,
  };
}

/**
 * A card's description as the parts the conversation drew, in their order, or null when it holds no such work (a
 * link, a request in a person's own words): those stay the app's plain article. Anything the reader doesn't know
 * stays as words in its place, so nothing written on the card is ever left out.
 */
export function readCardSheet(text: string, locale: string): SheetPiece[] | null {
  const source = text.replace(/\r\n?/g, "\n").replace(/[\u200b\ufeff]/g, "");
  const runs = source.split(TAG_SPLIT);
  const tagged = runs.length > 1;
  // What a block wrote ends at its tag; the card's own words come after it.
  const sections = runs.flatMap((run, i) => sectionsOf(run, tagged && i < runs.length - 1));
  if (!runs.some((run) => run.trim())) return null;
  const shell = shellOf(locale);
  const pieces: SheetPiece[] = [];
  let scenes = 0;
  let slides = 0;
  const draw = (part: Record<string, unknown>) => {
    const key = `s${pieces.length}`;
    pieces.push({ key, part: { ...part, key } as BlockViewPart });
  };
  const words = (lines: string[]) => {
    const body = lines.join("\n").trim();
    if (body) pieces.push({ key: `s${pieces.length}`, source: body });
  };
  const head = (title: string) => title && draw({ kind: "heading", text: title });

  /** Loose paragraphs: tags, a hook on one line, facts with their names, else words. */
  const loose = (lines: string[]) => {
    const paragraphs = lines
      .join("\n")
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    let held: string[] = [];
    const flush = () => {
      if (held.length) words([held.join("\n\n")]);
      held = [];
    };
    for (const p of paragraphs) {
      const rows = p.split("\n").map((x) => x.trim());
      const tags = rows.length === 1 ? TAGS.exec(p) : null;
      const hook = rows.length === 1 ? HOOK_LINE.exec(p) : null;
      const facts = rows.map((x) => FIELD.exec(x));
      const note = /^_([^_]+)_$/.exec(p);
      if (tags) {
        flush();
        const items = (tags[1] ?? "").split(/\s+·\s+/).filter(Boolean);
        draw({ kind: "tags", items });
      } else if (hook) {
        flush();
        draw({ kind: "hook", label: hook[1], text: { before: hook[2], mark: "", after: "" } });
      } else if (note) {
        flush();
        draw({ kind: "note", text: note[1] });
      } else if (facts.every(Boolean) && !MARKED.test(p)) {
        flush();
        draw({ kind: "fields", items: facts.map((f) => ({ label: f?.[1]?.trim(), value: f?.[2]?.trim() })) });
      } else held.push(p);
    }
    flush();
  };

  for (const s of sections) {
    const full = s.lines.join("\n").trim();
    if (!full) {
      // A title with nothing under it is still something someone wrote.
      if (s.title) words([`**${s.title.replace(/\*\*/g, "")}**`]);
      continue;
    }
    const script = grouped(s.lines, beatAt, labelled);
    if (script.items.length >= (s.ours ? 1 : 2)) {
      scenes += script.items.length;
      const items = script.items.map((b) => beatOf(b.head, b.body));
      const lead = script.lead.map((x) => x.trim()).filter(Boolean);
      const pace = lead.map((x) => PACE.exec(x)?.[1]).find(Boolean) ?? "";
      const named = lead.map((x) => STYLE.exec(x)?.[1] ?? (PACE.test(x) ? "" : x)).filter(Boolean);
      // What comes before the first scene says how the script is shot only under the script's own title.
      const [title, shot] = s.old ? unfolded(s.title) : [s.title, ""];
      const style = s.title ? [shot, ...named].filter(Boolean) : [];
      if (!s.title) loose(script.lead);
      draw({
        ...shell.timeline,
        label: title,
        pace,
        style: style.join("\n"),
        teleprompter: items.length > 1,
        reviewable: false,
        spokenScript: items.map((b) => b.text).join("\n\n"),
        flaggedCount: items.filter((b) => b.flagged).length,
        items,
      });
      loose(script.rest);
      continue;
    }
    const numbered = s.old && !PASTED.test(s.title) && s.lines.some((x) => /^01\s/.test(x.trim()));
    const oursSlide = (x: string) => SLIDE.exec(x) ?? (numbered ? LINE_SLIDE.exec(x) : null);
    const carousel = grouped(s.lines, oursSlide, labelled);
    // Slides count from 01: a hook that opens with a number ("18 nights in…") is words, not a slide.
    if (carousel.items[0]?.head[1] === "01") {
      const items = carousel.items.map(({ head: h, body }) => {
        const art = body.map((x) => ART.exec(x)?.[1]).filter(Boolean);
        const title = h[3] ?? "";
        const cta = body.map((x) => CTA.exec(x)?.[1]).find(Boolean) ?? "";
        const said = body.filter((x) => !ART.test(x) && !CTA.test(x)).join("\n");
        const of = { tag: h[2] ?? "", title, text: said, art: art.join("\n") };
        return { ...of, cta, edited: false, baseTitle: title, baseText: said, baseArt: of.art };
      });
      slides += items.length;
      loose(carousel.lead);
      const [only] = items;
      if (items.length === 1 && only) {
        if (s.title && !/^(?:pe[cç]a|piece)$/i.test(s.title)) draw({ kind: "note", text: s.title });
        draw({
          ...shell.poster,
          eyebrow: only.tag,
          title: { before: only.title, mark: "", after: "" },
          sub: only.text,
          button: only.cta,
          art: only.art,
        });
      } else
        draw({ ...shell.slides, label: s.title, editable: false, preview: null, account: "", editedCount: 0, items });
      loose(carousel.rest);
      continue;
    }
    const rows = full.split("\n").map((x) => x.trim());
    const bold = s.ours && !PASTED.test(s.title) ? /^\*\*([^*]+)\*\*$/.exec(rows[0] ?? "") : null;
    if (bold) {
      const under = rows.slice(1).join("\n").trim();
      const support = splitSupport(`x\n${under}`).main === "x" ? under : "";
      const text = [bold[1], support].filter(Boolean).join("\n");
      draw({ kind: "hook", label: s.title, text: { before: text, mark: "", after: "" } });
      if (under && !support) loose(s.lines.slice(s.lines.findIndex((x) => x.trim()) + 1));
      continue;
    }
    const paragraphs = full.split(/\n\s*\n/);
    if (
      HOOK_TITLE.test(s.title) &&
      paragraphs.length === 1 &&
      rows.length <= 3 &&
      !MARKED.test(full) &&
      !bulleted(rows)
    ) {
      draw({ kind: "hook", label: s.title, text: { before: full, mark: "", after: "" } });
      continue;
    }
    const bullets = rows.filter(Boolean).map((x) => BULLET.exec(x)?.[1]);
    const plain = !MARKED.test(full);
    const named = rows.filter(Boolean).every((x) => FIELD.test(x));
    if (plain && bullets.every(Boolean) && !PASTED.test(s.title)) {
      head(s.title);
      const facts = rows.filter(Boolean).map((x) => FIELD.exec(x));
      if (facts.every(Boolean))
        draw({ kind: "fields", items: facts.map((f) => ({ label: f?.[1]?.trim(), value: f?.[2]?.trim() })) });
      else draw({ kind: "list", items: bullets });
    } else if (!/\]\(|\*\*/.test(full) && !(named && !s.ours) && (PASTED.test(s.title) || (s.ours && plain))) {
      draw({
        ...shell.copy,
        label: s.title,
        text: full,
        baseText: full,
        editable: false,
        edited: false,
        preview: null,
        fold: null,
      });
    } else {
      head(s.title);
      loose(s.lines);
    }
  }
  // A person's own words with a stray "Nome: valor" are no sheet: only work that came from a block, a script or slides.
  return tagged || scenes > 1 || slides > 1 ? pieces : null;
}
