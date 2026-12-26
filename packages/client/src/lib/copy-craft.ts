/*
 * Working on an agent's written delivery in the conversation: copying only the delivery (the caption, the e-mail, the
 * message) without the agent's words around it, putting the start of one caption option together with the end of
 * another, and taking back a single detail of an earlier version (`rewrite.ts` keeps the versions). Pure rules, read by
 * the web and the phone alike.
 */

/** A line that opens a reply before the delivery: "Claro! Aqui está a legenda:", "Segue o e-mail:", "Here it is:". */
const INTRO =
  /^(?:claro|certo|perfeito|ótimo|otimo|beleza|pronto|feito|combinado|show|vamos lá|aqui (?:está|estão|vai|vão|tem)|segue[m]?|preparei|escrevi|fiz|sure|of course|absolutely|great|certainly|done|okay|ok|here(?:'s| is| are| you go)|i(?:'ve| have)? (?:wrote|written|drafted|made|prepared))\b/iu;

/** A paragraph after the delivery that talks to the person: "Quer que eu ajuste?", "Se quiser, faço outra.". */
const OUTRO =
  /^(?:(?:\*\*|__)?(?:quer que|se quiser|se preferir|posso|prefere|me avise|me diga|me fala|caso queira|caso precise|espero que|qualquer (?:coisa|ajuste|dúvida)|obs\.?|observação|observações|nota|dica|lembrando que|want me|would you like|should i|let me know|if you(?:'d)? (?:like|want|prefer)|i can|hope (?:this|that|it)|note|tip|p\.?s\.?)\b)/iu;

/** A heading that starts the agent's explanation after the delivery: "Por que funciona:", "Why it works:". */
const EXPLANATION =
  /^(?:#{1,6}\s*)?(?:\*\*|__)?(?:por que (?:funciona|essa|esta|este|escolhi)|porque funciona|explicação|explicando|notas?|observações|o que (?:mudei|eu fiz|fiz)|why (?:it works|this works)|explanation|notes|what i changed)\b/iu;

const DELIVERY_LABEL =
  /^(?:#{1,6}\s*)?(?:\*\*|__)?(?:legenda|mensagem|e-?mail|caption|message|texto|copy|roteiro|script)(?:\*\*|__)?:\s*(?:\*\*|__)?$/iu;

const paragraphsOf = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

const oneLine = (p: string) => !p.includes("\n");

/** Quotes or bold around the whole delivery ("“Texto”", "**Texto**"): the delivery is what is inside. */
function unwrap(text: string) {
  let t = text.trim();
  const quoted = /^(["“”'«])([\s\S]+)(["“”'»])$/u.exec(t);
  if (quoted?.[2] && !/["“”]/u.test(quoted[2])) t = quoted[2].trim();
  if (/^>\s?/m.test(t) && t.split("\n").every((l) => /^>\s?/.test(l) || l.trim() === ""))
    t = t.replace(/^>\s?/gm, "").trim();
  return t;
}

/** One fenced block among chatter: the block is the delivery. */
function fencedDelivery(text: string) {
  const fences = [...text.matchAll(/```[^\n]*\n([\s\S]*?)\n?```/g)];
  if (fences.length !== 1) return null;
  const inside = fences[0]?.[1]?.trim();
  return inside || null;
}

/** The paragraphs the agent said around the delivery, cut from both ends. */
export function trimChatter(text: string): string {
  const parts = paragraphsOf(text);
  while (parts.length > 1) {
    const first = parts[0] ?? "";
    if (oneLine(first) && first.length <= 200 && (DELIVERY_LABEL.test(first) || INTRO.test(first))) parts.shift();
    else break;
  }
  const explained = parts.findIndex((p, i) => i > 0 && EXPLANATION.test(p));
  if (explained > 0) parts.splice(explained);
  while (parts.length > 1) {
    const last = parts.at(-1) ?? "";
    if (last.length <= 280 && OUTRO.test(last.replace(/^[-–—]\s*/, ""))) parts.pop();
    else break;
  }
  return unwrap(parts.join("\n\n"));
}

/**
 * Only the delivery of an agent's reply, without its introduction and explanations; null when there is nothing to
 * leave out (Copiar texto copies the same).
 */
export function deliveryOf(body: string): string | null {
  const whole = body.trim();
  if (!whole) return null;
  const fenced = fencedDelivery(whole);
  const delivery = fenced ?? trimChatter(whole);
  if (!delivery || delivery === whole) return null;
  return delivery;
}

// ── Caption options ──────────────────────────────────────────────────────────

/** One option of an agent's reply, cut where its start ends and its end begins. */
export interface CaptionOption {
  /** "Opção 1", as the reply names it (or its number). */
  label: string;
  text: string;
  start: string;
  end: string;
  /** What stood between the start and the end (a space, a line break). */
  joint: string;
}

const OPTION_HEADER =
  /^(?:#{1,6}\s*(?:(?:\*\*|__)\s*)?|(?:\*\*|__)\s*)?((?:op[çc][ãa]o|opcao|option|legenda|caption|versão|versao|version|alternativa|alternative|sugestão|sugestao)\s*(?:\d{1,2}|[A-E])\b)[^\n:—–-]*(?:\*\*|__)?\s*[:—–-]?\s*(?:\*\*|__)?\s*(.*)$/iu;
const OPTION_WORDS =
  /\b(?:legendas?|op[çc](?:ão|ões)|captions?|options?|versões|versions|alternativas?|alternatives)\b/iu;
const NUMBERED = /^\s*(\d{1,2})[.)]\s+(.*)$/u;
const HASHTAGS = /^(?:[#@][\p{L}\p{N}_]+[\s,]*)+$/u;

function optionBlocks(body: string): { label: string; text: string }[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const headed: { label: string; lines: string[] }[] = [];
  for (const line of lines) {
    const trimmed = line.trimStart();
    const head = OPTION_HEADER.exec(trimmed);
    if (head?.[1]) {
      // A heading's own words ("### Opção 1 — Direta", "**Opção 2 – mais curta**") name it; they aren't the caption.
      const said = (head[2] ?? "").trim();
      const subtitle = trimmed.startsWith("#") || /(?:\*\*|__)$/.test(said) || said.length < 15;
      headed.push({ label: head[1].replace(/\s+/g, " ").trim(), lines: said && !subtitle ? [said] : [] });
    } else headed.at(-1)?.lines.push(line);
  }
  if (headed.length >= 2) return headed.map((h) => ({ label: h.label, text: h.lines.join("\n") }));
  // A numbered list is options only where the reply says so: steps and reasons are numbered too.
  if (!OPTION_WORDS.test(body)) return [];
  const numbered: { label: string; lines: string[] }[] = [];
  for (const line of lines) {
    const item = NUMBERED.exec(line);
    if (item?.[1]) numbered.push({ label: item[1], lines: [item[2] ?? ""] });
    else if (numbered.length > 0 && line.trim() !== "" && /^\s+/.test(line)) numbered.at(-1)?.lines.push(line.trim());
    else if (numbered.length > 0 && line.trim() !== "") numbered.at(-1)?.lines.push(line);
  }
  return numbered.length >= 2 ? numbered.map((n) => ({ label: n.label, text: n.lines.join("\n") })) : [];
}

/** A text's sentences and lines, each with what stood before it. */
function unitsOf(text: string) {
  const units: { sep: string; text: string }[] = [];
  const re = /([.!?…]+["”')\]]*)([ \t]+|\n+)|\n+/gu;
  let at = 0;
  let sep = "";
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = m.index + (m[1]?.length ?? 0);
    const piece = text.slice(at, end);
    const gap = m[1] ? (m[2] ?? "") : m[0];
    if (piece.trim()) {
      units.push({ sep, text: piece });
      sep = gap;
    } else if (units.length > 0) sep += piece + gap;
    at = end + gap.length;
  }
  const rest = text.slice(at);
  if (rest.trim()) units.push({ sep, text: rest });
  return units;
}

function partsOf(text: string): Pick<CaptionOption, "start" | "end" | "joint"> | null {
  const units = unitsOf(text);
  const core = units.filter((u) => !HASHTAGS.test(u.text.trim()));
  if (core.length < 2) return null;
  const k = Math.ceil(core.length / 2);
  const cut = units.indexOf(core[k] as (typeof units)[number]);
  if (cut <= 0) return null;
  const start = units
    .slice(0, cut)
    .map((u, i) => (i === 0 ? u.text : u.sep + u.text))
    .join("");
  const end = units
    .slice(cut)
    .map((u, i) => (i === 0 ? u.text : u.sep + u.text))
    .join("");
  return { start: start.trim(), end: end.trim(), joint: units[cut]?.sep || " " };
}

/**
 * The options of an agent's reply that can be put together ("Opção 1", "Legenda 2", or a numbered list of long
 * items), each cut in a start and an end. Fewer than two: nothing to combine.
 */
export function captionOptionsOf(body: string): CaptionOption[] {
  const blocks = optionBlocks(body);
  const options = blocks.flatMap((b, i) => {
    const text = unwrap(i === blocks.length - 1 ? trimChatter(b.text) : b.text.trim());
    if (text.length < 30) return [];
    const parts = partsOf(text);
    return parts ? [{ label: b.label, text, ...parts }] : [];
  });
  return options.length >= 2 ? options : [];
}

/** The start of one option followed by the end of another. */
export function combineCaption(first: CaptionOption, second: CaptionOption) {
  return `${first.start}${second.joint.includes("\n") ? second.joint : " "}${second.end}`;
}

// ── One detail of an earlier version ─────────────────────────────────────────

/** A detail that changed between an earlier version (`before`) and the current text (`now`), where it is now. */
export interface RevisionHunk {
  before: string;
  now: string;
  /** Where `now` starts in the current text. */
  at: number;
}

const tokensOf = (text: string) => text.match(/\s+|[^\s]+/gu) ?? [];
/** A detail's comparison table stays under this many cells; past it the whole middle is one detail. */
const MAX_CELLS = 400_000;

/** Every detail that changed from `before` to `now`, word by word, in the order they appear. */
export function revisionHunks(before: string, now: string): RevisionHunk[] {
  if (before === now) return [];
  const a = tokensOf(before);
  const b = tokensOf(now);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const offset = b.slice(0, head).join("").length;
  if (midA.length * midB.length > MAX_CELLS) return [{ before: midA.join(""), now: midB.join(""), at: offset }];
  // Longest common subsequence of the middles, then the runs between its matches.
  const n = midA.length;
  const m = midB.length;
  const table = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      table[i * (m + 1) + j] =
        midA[i] === midB[j]
          ? (table[(i + 1) * (m + 1) + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * (m + 1) + j] ?? 0, table[i * (m + 1) + j + 1] ?? 0);
  const hunks: RevisionHunk[] = [];
  let i = 0;
  let j = 0;
  let pos = offset;
  let open: RevisionHunk | null = null;
  // Two changes with only a space between them read as one detail ("R$ 10" → "R$ 12").
  let gap: string | null = null;
  const close = () => {
    if (open) hunks.push(open);
    open = null;
    gap = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) {
      const token = midA[i] ?? "";
      if (open && gap === null && /^\s+$/u.test(token) && (i + 1 < n || j + 1 < m) && midA[i + 1] !== midB[j + 1]) {
        gap = token;
      } else close();
      pos += token.length;
      i++;
      j++;
      continue;
    }
    const current: RevisionHunk = open ?? { before: "", now: "", at: pos };
    if (gap !== null) {
      current.before += gap;
      current.now += gap;
      gap = null;
    }
    open = current;
    if (j < m && (i >= n || (table[i * (m + 1) + j + 1] ?? 0) >= (table[(i + 1) * (m + 1) + j] ?? 0))) {
      current.now += midB[j] ?? "";
      pos += (midB[j] ?? "").length;
      j++;
    } else {
      current.before += midA[i] ?? "";
      i++;
    }
  }
  close();
  return hunks.map((h) => trimHunk(h));
}

/** A detail without the spaces both sides share at its edges. */
function trimHunk(h: RevisionHunk): RevisionHunk {
  let { before, now, at } = h;
  while (before.length && now.length && before[0] === now[0] && /\s/u.test(now[0] ?? "")) {
    before = before.slice(1);
    now = now.slice(1);
    at++;
  }
  while (before.length && now.length && before.at(-1) === now.at(-1) && /\s/u.test(now.at(-1) ?? "")) {
    before = before.slice(0, -1);
    now = now.slice(0, -1);
  }
  return { before, now, at };
}

/** The current text with this one detail as it was, every other edit kept. */
export function restoreHunk(now: string, hunk: RevisionHunk) {
  return `${now.slice(0, hunk.at)}${hunk.before}${now.slice(hunk.at + hunk.now.length)}`;
}

/** Which of the three ways the request to take one detail back says it: swap it, take it out, or put it back. */
export const restoreKind = (h: RevisionHunk) => (!h.now.trim() ? "putBack" : !h.before.trim() ? "remove" : "swap");

// ── "Faça assim daqui pra frente" ────────────────────────────────────────────

/** The kinds of written work a correction can be kept for (the server's `STANDING_WORK`). */
export const WORK_KINDS = ["caption", "email", "message", "post", "script"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

const WORK_WORDS: [WorkKind, RegExp][] = [
  ["caption", /\b(?:legendas?|captions?)\b/iu],
  ["email", /\b(?:e-?mails?|assunto:|subject:)/iu],
  ["script", /\b(?:roteiros?|scripts?)\b/iu],
  ["post", /\b(?:posts?|publicaç(?:ão|ões)|carross[ée]is|carrossel|carousel)\b/iu],
  ["message", /\b(?:mensage(?:m|ns)|whats(?:app)?|messages?|dms?)\b/iu],
];

/** The kind of work a correction is about: the person's words first, then the agent's reply. */
export function workKindOf(...texts: (string | null | undefined)[]): WorkKind | null {
  for (const text of texts) {
    if (!text) continue;
    for (const [kind, re] of WORK_WORDS) if (re.test(text)) return kind;
  }
  return null;
}

/** The person's correction without the agent's handle in front ("@ada troque…" → "troque…"). */
export const correctionText = (body: string) => body.trim().replace(/^@\S+\s+/u, "");
