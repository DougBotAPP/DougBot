/** Quoted fields, doubled quotes and CR, LF or CRLF records. Stop at the consumer's bound before reading more. */
export function splitRecords(
  text: string,
  separator: string,
  limit: number,
  policy?: { blanks: "lines" | "records"; malformed: () => Error },
): string[][] {
  const rows: string[][] = [];
  const len = text.length;
  const sepCode = separator.length === 1 ? separator.charCodeAt(0) : -1;
  const allowMidQuote = policy?.blanks === "records";
  const skipBlankLines = policy?.blanks === "lines";
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let started = false;
  let hasNonEmpty = false;
  const finish = () => {
    row.push(field);
    // Sheets keep row positions. A login with empty columns still counts toward the vault's import cap.
    if (!policy || (skipBlankLines ? row.length > 1 || field !== "" : hasNonEmpty || field !== "")) {
      rows.push(row);
    }
    row = [];
    field = "";
    started = false;
    hasNonEmpty = false;
  };
  for (let i = 0; i < len && rows.length < limit; i++) {
    if (quoted) {
      let start = i;
      while (i < len) {
        if (text.charCodeAt(i) === 34) {
          if (i + 1 < len && text.charCodeAt(i + 1) === 34) {
            const seg = text.slice(start, i + 1);
            field = field === "" ? seg : field + seg;
            i += 2;
            start = i;
            continue;
          }
          if (i > start) {
            const seg = text.slice(start, i);
            field = field === "" ? seg : field + seg;
          }
          quoted = false;
          break;
        }
        i++;
      }
      if (quoted) {
        if (len > start) {
          const seg = text.slice(start, len);
          field = field === "" ? seg : field + seg;
        }
        break;
      }
      continue;
    }
    const c = text.charCodeAt(i);
    if (c === 34 && (!started || allowMidQuote)) {
      quoted = true;
      started = true;
    } else if (c === sepCode) {
      if (field !== "") hasNonEmpty = true;
      row.push(field);
      field = "";
      started = false;
    } else if (c === 13 || c === 10) {
      if (c === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) i++;
      finish();
    } else {
      const start = i;
      i++;
      while (i < len) {
        const ch = text.charCodeAt(i);
        if (ch === sepCode || ch === 13 || ch === 10 || (ch === 34 && allowMidQuote)) break;
        i++;
      }
      const seg = text.slice(start, i);
      field = field === "" ? seg : field + seg;
      started = true;
      i--;
    }
  }
  if (quoted && policy) throw policy.malformed();
  if (rows.length < limit && (field !== "" || row.length > 0)) finish();
  return rows;
}
