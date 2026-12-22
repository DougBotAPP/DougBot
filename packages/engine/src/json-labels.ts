import { isObjectDraft } from "./format";
import { carriesCredential, SECRET_WORDS } from "./tool-detail";

const LABEL_KEY = /^(?:classes|labels|r[oó]tulos)$/iu;
const LABEL_LIST = /\b(?:lista de|list of) ([\p{L}\d]+) (?:r[oó]tulos|labels)\b/iu;
const OBJECT_ONLY =
  /(?:^|[.?!;\n])[ \t]*(?:(?:return|answer|respond) only (?:with )?(?:a )?(?:valid )?json object|responda (?:somente|apenas) com (?:um )?objeto json)\b/i;

/** A whole field declaration following the object request. A partial list, an
 * alternative or an unknown annotation cannot license a shorter review. */
function declaredKeys(request: string) {
  const [start, other] = request.matchAll(new RegExp(OBJECT_ONLY.source, "gi"));
  if (!start || other) return;
  const end = start.index + start[0].length;
  const tail = request.slice(end);
  const list =
    /^(?: v[áa]lido)?(?:, (?:sem|without) markdown)?,? (?:com (?:exatamente )?(?:as chaves|os campos)|with (?:exactly )?(?:the )?(?:keys|fields)):? ([^.!?;\n]{1,512})(?=[.!?;\n]|$)/iu.exec(
      tail,
    );
  if (!list?.[1]) return;
  const names = list[1]
    .replace(/ \((?:strings?|lista de [\p{L}\d]+ r[oó]tulos|list of [\p{L}\d]+ labels)\)/giu, "")
    .split(/\s*,\s*(?:(?:e|and)\s+)?|\s+(?:e|and)\s+/iu);
  if (names.length < 2 || !names.every((k) => /^[\p{L}\d_-]{1,48}$/u.test(k))) return;
  const keys = new Set(names);
  if (keys.size !== names.length) return;
  // Only the matched introduction can contain the structural word "chaves".
  // Keep the list itself and every other sentence for the credential check.
  const intro = list[0].length - list[1].length;
  return {
    keys,
    exact: /\b(?:exactly|exatamente)\b/i.test(tail.slice(0, intro)),
    words: `${request.slice(0, end)} ${tail.slice(intro)}`,
  };
}

// JSON.parse keeps just the last occurrence of a repeated key. In valid JSON
// each top-level colon outside a string accounts for one original field.
function matchesKeys(reply: string, fields: string[], keys?: Set<string>, exact = true) {
  if (keys && ((exact && keys.size !== fields.length) || [...keys].some((k) => !fields.includes(k)))) return false;
  let depth = 0;
  let count = 0;
  for (const [token] of reply.matchAll(/"(?:[^"\\]|\\.)*"|[{}:]/g)) {
    if (token === "{") depth++;
    else if (token === "}") depth--;
    else if (token === ":" && depth === 1) count++;
  }
  return fields.length === count;
}

// A pair of literal quotation requests can identify a transposition without
// interpreting page contents. Require both ends of each passage, in full words.
function quotePlacement(request: string, keys: Set<string>, data: Record<string, unknown>) {
  const [a, b, other] = request.matchAll(
    /(?:^|[.?!;\n])[ \t]*(?:em|in) ([\p{L}\d_-]{1,48}) (?:copie literalmente|quote verbatim) ([^.!?;\n]{1,256})(?=[.!?;\n]|$)/giu,
  );
  if (!a || !b) return;
  if (other || a[1] === b[1]) return "unclear";
  function field(match: RegExpExecArray) {
    const [, key, description] = match;
    if (!key || !keys.has(key) || !description || !Object.hasOwn(data, key)) return;
    const value = data[key];
    if (typeof value !== "string") return;
    const ends =
      /(?:(?:^| que )começa por|(?:^|, )desde|(?:^| (?:sentence|passage|text|quote) )beginning(?: with)?) ([\p{L}\d -]{2,64}?) (?:e termina com|até o ponto de|and ending(?: with)?) ([\p{L}\d -]{2,64})$/iu.exec(
        description,
      );
    if (!ends?.[1] || !ends[2]) return;
    const [, start, end] = ends;
    return {
      text: value.trim().replace(/\s+/g, " ").replace(/\.$/, ""),
      fits: (s: string) => s.startsWith(start) && /^[ ,;:]/.test(s.slice(start.length)) && s.endsWith(` ${end}`),
    };
  }
  const first = field(a);
  const second = field(b);
  if (!first || !second) return "unclear";
  const left = first.fits(first.text);
  const right = second.fits(second.text);
  if (left && right) return;
  if (!left && !right && first.fits(second.text) && second.fits(first.text)) return "swapped";
  return "unclear";
}

/** A direct request for one label per item from an explicit list of simple names.
 * The choices stay in the person's message. Never put them into instructions. */
function jsonLabels(request: string) {
  if (!/\bjson\b/i.test(request)) return;
  const [list, other] = request.matchAll(
    /(?:^|[.?!;\n])[ \t]*use (?:um r[oó]tulo por \p{L}+ entre|one label per \p{L}+ (?:from|among)) ([^.!?;\n()]{3,512})(?=[ \t]*(?:\([^()\n]{1,80}\))?[.?!;\n]|$)/giu,
  );
  if (!list?.[1] || other) return;
  const names = list[1].trim().split(/\s*,\s*(?:(?:and|or|ou|e)\s+)?|\s+(?:and|or|ou|e)\s+/iu);
  if (names.length < 2 || !names.every((name) => /^[\p{L}_][\p{L}\p{M}\d_-]{0,39}$/u.test(name))) return;
  const choices = new Set(names);
  if (choices.size === names.length) return choices;
}

const counts = [
  "one two three four five six seven eight nine ten eleven twelve",
  "um dois três quatro cinco seis sete oito nove dez onze doze",
].map((words) => words.split(" "));

function labelCount(request: string) {
  const [list, other] = request.matchAll(new RegExp(LABEL_LIST.source, "giu"));
  if (!list?.[1] || other) return;
  const word = list[1].toLowerCase();
  if (/^[1-9]\d{0,2}$/.test(word)) return Number(word);
  for (const language of counts) {
    const index = language.indexOf(word);
    if (index >= 0) return index + 1;
  }
}

/** A shorter review is only for a closed data response. Every passage supplied
 * by the built-in reader must occur as a field value, with no free-form additions. */
export function citedData(request: string, reply: string, quotes: ReadonlySet<string>) {
  if (!quotes.size || reply.length > 4000 || !/\bjson\b/i.test(request) || !isObjectDraft(reply)) return false;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(reply);
  } catch {
    return false;
  }
  const declared = declaredKeys(request);
  if (!declared && /\b(?:with (?:exactly )?(?:the )?(?:keys|fields)|com (?:exatamente )?os campos)\b/i.test(request))
    return false;
  if (!matchesKeys(reply, Object.keys(data), declared?.keys)) return false;
  if (declared && quotePlacement(request, declared.keys, data)) return false;
  if (
    SECRET_WORDS.test(declared?.words ?? request) ||
    SECRET_WORDS.test(reply) ||
    carriesCredential(request) ||
    carriesCredential(reply)
  )
    return false;
  const missing = new Set(quotes);
  const keys = declared?.keys ?? new Set(request.match(/[\p{L}\d_-]+/gu));
  const choices = jsonLabels(request);
  const needsLabels = !!declared && (!!choices || LABEL_LIST.test(request));
  let labeled = false;
  for (const [key, value] of Object.entries(data)) {
    if (key.length > 48 || !keys.has(key) || SECRET_WORDS.test(key)) return false;
    if (typeof value === "string") {
      if (needsLabels && LABEL_KEY.test(key)) return false;
      if (SECRET_WORDS.test(value) || carriesCredential(value) || !missing.delete(value)) return false;
    } else {
      if (labeled || !LABEL_KEY.test(key) || !Array.isArray(value)) return false;
      if (!choices || value.length !== labelCount(request) || !value.every((x) => choices.has(x))) return false;
      labeled = true;
    }
  }
  return missing.size === 0 && (!needsLabels || labeled);
}

// Only report the shape of an explicitly case-sensitive list. Neither the items nor
// their meanings belong in the instruction. A partial or ambiguous list contributes nothing.
function caseHint(request: string, count: number | undefined) {
  if (!count || count > 24) return "";
  const [list, other] = request.matchAll(
    /(?:^|[.?!;,\n])[ \t]*(?:preserv(?:e|ing) (?:the )?case(?:,? in this order)?|preserv(?:e|ando) a caixa(?:,? nesta ordem)?): *([^.!?:;\n]{1,512})(?=[.?!;\n]|$)/giu,
  );
  if (!list?.[1] || other) return "";
  const items = list[1].split(",").map((s) => s.trim());
  if (items.length !== count) return "";
  const positions = [];
  const mixed = [];
  const phrases = [];
  for (const [i, item] of items.entries()) {
    if (!/^[\p{L}\p{M} -]+$/u.test(item) || !/\p{Cased}/u.test(item)) return "";
    const shape = item === item.toUpperCase() ? "upper" : item === item.toLowerCase() ? "lower" : "mixed";
    positions.push(`${i + 1}=${shape}`);
    if (shape === "mixed") mixed.push(i + 1);
    if (item.includes(" ")) phrases.push(i + 1);
  }
  return [
    ` Input case by position: ${positions.join(", ")}.`,
    mixed.length ? ` Mixed case at ${mixed.join(", ")} cannot match a rule limited to all caps or all lowercase.` : "",
    phrases.length ? ` Keep modifiers and negation when classifying whole phrases at ${phrases.join(", ")}.` : "",
  ].join("");
}

// Report a single substitution by position. Another one-edit spelling (even an
// insertion or deletion) makes the suggestion ambiguous. Never supply an answer.
function spellingHint(value: string, choices: Set<string>) {
  if (value.length > 80) return ""; // At most 40 Unicode code points in an option.
  const segments = new Intl.Segmenter();
  const split = (s: string) => Array.from(segments.segment(s), (x) => x.segment);
  const actual = split(value);
  let hint = "";
  for (const [index, choice] of [...choices].entries()) {
    const option = split(choice);
    if (Math.abs(actual.length - option.length) > 1) continue;
    let i = 0;
    while (i < actual.length && actual[i] === option[i]) i++;
    const a = i + Number(actual.length >= option.length);
    const b = i + Number(option.length >= actual.length);
    if (actual.slice(a).join("") !== option.slice(b).join("")) continue;
    if (hint || actual.length !== option.length) return "";
    hint = `Option ${index + 1} differs only at character ${i + 1}. Check its meaning before choosing. `;
  }
  return hint;
}

/** Before drafting, explain the shape. Afterwards, check syntax and explicit
 * constraints on labels. The agent decides what each item means. */
export function labelInstruction(request: string, reply?: string) {
  if (reply !== undefined && !/^\s*\{/.test(reply)) return;
  const choices = jsonLabels(request);
  if (!choices && (reply === undefined || !OBJECT_ONLY.test(request))) return;
  let data: Record<string, unknown> | undefined;
  if (reply !== undefined) {
    try {
      data = JSON.parse(reply);
    } catch {
      if (isObjectDraft(reply))
        return "The draft is invalid JSON. Return one valid object. Check every key and value, escape control characters inside strings and preserve the requested spellings.";
      return;
    }
  }
  const declared = data && declaredKeys(request);
  if (declared && data && !matchesKeys(reply ?? "", Object.keys(data), declared.keys, declared.exact))
    return "Check the requested JSON fields and their spelling. Include each once and respect any limit on extra fields.";
  const quote =
    declared && data && quotePlacement(request, declared.keys, data) === "swapped"
      ? "The two quotations appear under each other's JSON fields. Check each requested beginning and ending against the evidence before reassigning them."
      : undefined;
  const labels = choices && checkLabels(request, choices, data, !!declared);
  return quote && labels ? `${quote} ${labels}` : (quote ?? labels);
}

function checkLabels(
  request: string,
  choices: Set<string>,
  data: Record<string, unknown> | undefined,
  declared: boolean,
) {
  const count = labelCount(request);
  const instruction = `Return ${count ? `exactly ${count} labels, ` : ""}one label per input item in its original order. Check each item's case against the evidence.${caseHint(request, count)} Options may repeat or go unused. Copy each chosen label exactly into the JSON array.`;
  if (!data) return instruction;
  const [values, other] = Object.entries(data)
    .filter(([key]) => LABEL_KEY.test(key))
    .map(([, value]) => value);
  if (other !== undefined) return;
  if (!Array.isArray(values) || !values.every((v) => typeof v === "string"))
    return declared && values !== undefined && count ? instruction : undefined;
  if (count && values.length !== count) return `The draft has ${values.length} labels. ${instruction}`;
  for (const [index, value] of values.entries()) {
    if (!choices.has(value))
      return `Label ${index + 1} is outside the allowed set. ${spellingHint(value, choices)}${instruction}`;
  }
}
