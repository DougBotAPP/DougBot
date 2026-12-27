/** A single new native Drive file with the ordinary destination. This may
 * narrow a creation form. Never infer a grant to widen an audience. */
export type DriveOutput = "table" | "document" | "diagram";

export function driveOutputOf(value: unknown): DriveOutput | undefined {
  return value === "table" || value === "document" || value === "diagram" ? value : undefined;
}

export function driveRequest(text: string): DriveOutput | undefined {
  if (text.length > 360 || /[\n\r`<>/\\:]/.test(text)) return;
  const words = text
    .trim()
    .replace(/^@\S+\s+/, "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ +/g, " ");
  const match =
    /^(?:(?:please|por favor),? )?(?:crie|criar|monte|prepare|gere|create|make|generate|crea|prepara) (?:(?:um|uma|un|una|a|the|o) )?(tabela|table|tabla|documento|document|diagrama|diagram)\b(.*)$/.exec(
      words,
    );
  const rest = match?.[2];
  if (!rest || /[@#?;"'_=]/.test(rest)) return;
  // Accept an unqualified destination, either directly after the format or
  // at the end of the brief. Project folders and publication have their own fields.
  if (
    !/^ (?:no|in|en el|en) drive(?:[.!]?$| (?:com|sobre|de|do|da|contendo|with|for|from|of|about|showing|using|con|del) )/.test(
      rest,
    ) &&
    !/ (?:no|in|en el|en) drive[.!]?$/.test(rest)
  )
    return;
  const placement =
    /\b(?:google|folder\w*|pasta\w*|carpeta\w*|raiz|root|project\w*|projeto\w*|proyecto\w*|draft\w*|rascunho\w*|borrador\w*|private|privad\w*|personal|pessoal)\b/;
  const audience =
    /\b(?:team\w*|time|equipe\w*|equipo\w*|all|tod[oa]s?|everyone|workspace|empresa|organization|organizacao|company|grup\w*|canal|channel|share\w*|sharing|compart\w*|partilh\w*|acesso|access|visib\w*|visiv\w*)\b/;
  const action =
    /\b(?:deliver|send|post|publish|publi\w*|envi\w*|mand\w*|encaminh\w*|agend\w*|schedule|delete|update|edit\w*|atualiz\w*|alter\w*|upload|attach|export\w*|anex\w*|skill\w*|habilidade\w*)\b/;
  const otherFile =
    /\b(?:tabela\w*|table\w*|tabla\w*|document\w*|diagram\w*|spreadsheet|planilha|pdf|excel|word|html|slides|code|codigo|script\w*)\b/;
  if (placement.test(rest) || audience.test(rest) || action.test(rest) || otherFile.test(rest)) return;
  switch (match?.[1]) {
    case "tabela":
    case "table":
    case "tabla":
      return "table";
    case "documento":
    case "document":
      return "document";
    case "diagrama":
    case "diagram":
      return "diagram";
  }
}
