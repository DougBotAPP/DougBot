/** Quoted fields, doubled quotes and CR, LF or CRLF records. Stop at the consumer's bound before reading more. */
export function splitRecords(
  text: string,
  separator: string,
  limit: number,
  policy?: { blanks: "lines" | "records"; malformed: () => Error },
): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let started = false;
  const finish = () => {
    row.push(field);
    // Sheets keep row positions. A login with empty columns still counts toward the vault's import cap.
    if (!policy || (policy.blanks === "lines" ? row.length > 1 || field !== "" : row.some((c) => c !== "")))
      rows.push(row);
    row = [];
    field = "";
    started = false;
  };
  for (let i = 0; i < text.length && rows.length < limit; i++) {
    const c = text.charAt(i);
    if (quoted) {
      if (c !== '"') field += c;
      else if (text.charAt(i + 1) === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && (!started || policy?.blanks === "records")) {
      quoted = true;
      started = true;
    } else if (c === separator) {
      row.push(field);
      field = "";
      started = false;
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && text.charAt(i + 1) === "\n") i++;
      finish();
    } else {
      field += c;
      started = true;
    }
  }
  if (quoted && policy) throw policy.malformed();
  if (rows.length < limit && (field !== "" || row.length > 0)) finish();
  return rows;
}
