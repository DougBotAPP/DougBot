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
  const [list, other] = request.matchAll(/\b(?:lista de|list of) ([\p{L}\d]+) (?:r[oó]tulos|labels)\b/giu);
  if (!list?.[1] || other) return;
  const word = list[1].toLowerCase();
  if (/^[1-9]\d{0,2}$/.test(word)) return Number(word);
  for (const language of counts) {
    const index = language.indexOf(word);
    if (index >= 0) return index + 1;
  }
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

/** Before drafting, explain the shape. Afterwards, only request a revision for a
 * demonstrable count or membership mismatch. The agent decides what each item means. */
export function labelInstruction(request: string, reply?: string) {
  if (reply !== undefined && !/^\s*\{/.test(reply)) return;
  const choices = jsonLabels(request);
  if (!choices) return;
  const count = labelCount(request);
  const instruction = `Return ${count ? `exactly ${count} labels, ` : ""}one label per input item in its original order. Check each item's case against the evidence. Options may repeat or go unused. Copy each chosen label exactly into the JSON array.`;
  if (reply === undefined) return instruction;
  try {
    const data = JSON.parse(reply);
    const [values, other] = Object.entries(data)
      .filter(([key]) => /^(?:classes|labels|r[oó]tulos)$/iu.test(key))
      .map(([, value]) => value);
    if (other !== undefined || !Array.isArray(values) || !values.every((v) => typeof v === "string")) return;
    if (count && values.length !== count) return `The draft has ${values.length} labels. ${instruction}`;
    for (const [index, value] of values.entries()) {
      if (!choices.has(value))
        return `Label ${index + 1} is outside the allowed set. ${spellingHint(value, choices)}${instruction}`;
    }
  } catch {
    // A partial answer has no reliable field positions.
  }
}
