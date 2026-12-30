// Only a closed data fence can contain soft wraps. Outside it an
// unlabelled line may be another instruction from the person.
function continuesOption(previous: string, line: string) {
  if (!previous || /[.!?;:]$/.test(previous) || /^[\p{L}\d][.)]/u.test(line)) return false;
  return (
    /^[\p{Ll}\d“—]/u.test(line) ||
    (/\p{Lu}/u.test(line[0] ?? "") && /(?:,|\b(?:de|do|da|dos|das|pelo|pela|em|e|no|na|of|the|and))$/.test(previous))
  );
}

export function labelledOptions(text: string, fenced = false) {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  const first = lines.findIndex((line) => /^A[.)][ \t]+\S/.test(line));
  if (first < 1) return;
  const roman = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
  let items = 0;
  for (const line of lines.slice(0, first)) {
    // A dotted list in the passage is distinct from parenthesized options.
    // Require consecutive Roman numerals and at least two items.
    if (fenced && lines[first]?.startsWith("A)")) {
      if (/^[A-Z]\. +[A-Z]\. +\S/.test(line)) continue;
      const item = /^([IVX]{1,4})\. +\S/.exec(line)?.[1];
      if (item) {
        if (item !== roman[items]) return;
        items++;
        continue;
      }
    }
    if (/^[A-Z][.)](?:\s|$)/.test(line)) return;
  }
  if (items === 1) return;
  const labels: string[] = [];
  let previous = "";
  let numeric = true;
  let hasDigit = false;
  for (const line of lines.slice(first)) {
    const label = /^([A-Z])[.)][ \t]+\S/.exec(line)?.[1];
    if (label) {
      if (label !== "ABCDEFGHIJ"[labels.length]) return;
      if (labels.length && !hasDigit) numeric = false;
      labels.push(label);
      hasDigit = false;
    } else if (line && (!fenced || !continuesOption(previous, line))) return;
    if (/\d/.test(line)) hasDigit = true;
    previous = line;
  }
  if (labels.length >= 2) return { labels, numeric: numeric && hasDigit };
}

// A format-only heading can end at a line break. A source on the same
// line still needs a colon and a complete fence. Unfenced text also needs
// the resource and action checks in suppliedTextTask.
export function choiceSource(text: string) {
  const end = text.search(/[:\n]/);
  if (end < 1 || end > 128) return;
  const colon = text[end] === ":";
  const head = text
    .slice(0, end)
    .trimEnd()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^(?:please|por favor),? +/, "")
    .replace(/ +/g, " ");
  if (
    !/^(?:responda (?:so|apenas|somente) com a letra da (?:alternativa|opcao) correta|(?:answer with|return) only the letter of the correct (?:option|answer))$/.test(
      colon ? head : head.replace(/\.$/, ""),
    )
  )
    return;
  const source = text.slice(end + 1);
  const body = source.trim();
  const fenced = body.startsWith("```");
  if (fenced) {
    if (body.indexOf("```", 3) !== body.length - 3) return;
  } else if ((colon && !/^[ \t]*\r?\n/.test(source)) || body.includes("`")) return;
  const parsed = labelledOptions(fenced ? body.slice(3, -3) : body, fenced);
  if (parsed) return { body, fenced, ...parsed };
}
