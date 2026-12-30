import { pastedJsonColumn, sensitiveField } from "./json-field";
import { SECRET_WORDS } from "./tool-detail";

// A narrow grammar for a single question and a complete, pasted numeric table.
// Unknown words, mixed separators, missing cells or ambiguous numbers leave the whole task to the agent.
const fold = (s: string) => s.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
const day = /^\d{2}\/\d{2}\/\d{4}$/;
function validDay(text: string) {
  if (!day.test(text)) return false;
  // Check the Gregorian date directly. Building and formatting an ISO
  // timestamp for each row also allocates several temporary strings.
  const d = Number(text.slice(0, 2));
  const month = Number(text.slice(3, 5));
  if (d < 1 || month < 1 || month > 12) return false;
  if (d <= 28) return true;
  if (month === 2) {
    const year = Number(text.slice(6));
    return d === 29 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  }
  return d <= (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
}

const scale = 10n ** 12n;
function decimal(text: string, separator: string) {
  const match = /^(-?)(\d{1,20})(?:([,.])(\d{1,12}))?$/.exec(text);
  if (!match || (match[3] && match[3] !== separator)) return;
  // A single group of three digits could also be thousands.
  if (match[4]?.length === 3 && match[2] !== "0") return;
  return BigInt((match[1] ?? "") + match[2] + (match[4] ?? "").padEnd(12, "0"));
}

// Round half away from zero only when precision was requested. Never approximate a repeating decimal silently.
function render(value: bigint, by: bigint, separator: string, places?: number) {
  const digits = places ?? 13;
  const numerator = (value < 0n ? -value : value) * 10n ** BigInt(digits);
  const denominator = scale * by;
  if (places === undefined && numerator % denominator) return;
  const rounded = (numerator + denominator / 2n) / denominator;
  const sign = value < 0n && rounded ? "-" : "";
  const s = rounded.toString().padStart(digits + 1, "0");
  if (!digits) return sign + s;
  const fraction = places === undefined ? s.slice(-digits).replace(/0+$/, "") : s.slice(-digits);
  return sign + s.slice(0, -digits) + (fraction ? separator + fraction : "");
}

function aggregate(task: string, values: bigint[], separator: string) {
  const condition =
    /^(?:quantos valores (?:da coluna )?# (?:sao |estao )?|count (?:values in )?# )(maiores que|menores que|iguais a|acima de|abaixo de|greater than|less than|equal to|[<>=]) (-?[\d.,]+)$/.exec(
      task,
    );
  if (condition?.[1] && condition[2]) {
    const limit = decimal(condition[2], separator);
    if (limit === undefined) return;
    const op = condition[1];
    return String(
      values.filter((v) =>
        /^(?:maiores|acima|greater|>)/.test(op)
          ? v > limit
          : /^(?:menores|abaixo|less|<)/.test(op)
            ? v < limit
            : v === limit,
      ).length,
    );
  }
  const precision = / (?:com (\d{1,2}) casas decimais|to (\d{1,2}) decimal places)$/.exec(task);
  const places = precision ? Number(precision[1] ?? precision[2]) : undefined;
  if (places !== undefined && places > 12) return;
  const operation = precision ? task.slice(0, precision.index) : task;
  const answer = (value: bigint, by = 1n) => render(value, by, separator, places);
  // Use pasted row order, including for descending dates. Only explicit
  // subtraction has a direction. "Difference between" can be unsigned.
  if (
    /^(?:subtraia o primeiro valor (?:da coluna |de )?# do ultimo(?: valor)?(?: da mesma coluna)?|subtract the first value (?:in |of )(?:column )?# from the last(?: value)?)$/.test(
      operation,
    )
  ) {
    const first = values[0];
    const last = values.at(-1);
    return first !== undefined && last !== undefined ? answer(last - first) : undefined;
  }
  if (!operation.endsWith(" #")) return;
  const query = operation
    .replace(/^(?:qual (?:e )?|calcule |what is |calculate )(?:[ao] |the )?/, "")
    .replace(/ (?:d?[ao] |of (?:the )?)?(?:coluna |column )?#$/, "");
  switch (query) {
    case "amplitude":
    case "amplitude total":
    case "range":
      return answer(values.reduce((a, b) => (a > b ? a : b)) - values.reduce((a, b) => (a < b ? a : b)));
    case "soma":
    case "some":
    case "total":
    case "sum":
      return answer(values.reduce((a, b) => a + b));
    case "media":
    case "media aritmetica":
    case "mean":
    case "average":
      return answer(
        values.reduce((a, b) => a + b),
        BigInt(values.length),
      );
    case "maior valor":
    case "maximo":
    case "maximum":
    case "max":
      return answer(values.reduce((a, b) => (a > b ? a : b)));
    case "menor valor":
    case "minimo":
    case "minimum":
    case "min":
      return answer(values.reduce((a, b) => (a < b ? a : b)));
    case "mediana":
    case "median": {
      values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const mid = Math.floor(values.length / 2);
      const upper = values[mid];
      const lower = values[mid - 1];
      if (upper === undefined) return;
      if (values.length % 2) return answer(upper);
      if (lower !== undefined) return answer(lower + upper, 2n);
      return;
    }
  }
}

function jsonAggregate(body: string) {
  const column = pastedJsonColumn(body);
  if (!column) return;
  const { cells, title, english } = column;
  const task = fold(title)
    .replace(/[.?]$/, "")
    .replace(
      /[.?] (?:responda (?:so|apenas|somente) com o numero|(?:answer with|return) (?:just|only) the number)$/,
      "",
    )
    .replace(/^sum the #$/, "sum #");
  const values: bigint[] = [];
  for (const cell of cells) {
    // Decimal points in JSON are independent of the requested output
    // language. Reject padded codes and ambiguous thousands separators.
    if (/^-?0\d/.test(cell)) return;
    const value = decimal(cell, ".");
    if (value === undefined) return;
    values.push(value);
  }
  return aggregate(task, values, english ? "." : ",");
}

export function tableAnswer(body: string): string | undefined {
  if (body.length > 32000 || !body.includes("\n") || SECRET_WORDS.test(body)) return;
  if (body.includes("```")) return jsonAggregate(body);
  const [heading, header, ...lines] = body.trim().split(/\r?\n/);
  if (!heading || heading.length > 250 || !header || !lines.length || lines.length > 1000) return;
  const delimiter = header.includes("\t") ? "\t" : header.includes(";") ? ";" : header.includes(",") ? "," : "\n";
  const names = header.split(delimiter).map(fold);
  if (
    names.length > 32 ||
    names.some(sensitiveField) ||
    new Set(names).size !== names.length ||
    !names.every((n) => /^[\p{L}][\p{L}\d_-]{0,40}$/u.test(n))
  )
    return;
  const rows = lines.map((line) => line.split(delimiter).map((cell) => cell.trim()));
  if (rows.some((row) => row.length !== names.length)) return;
  const title = fold(heading)
    .replace(/[:.?]$/, "")
    .replace(/^por favor,? /, "");
  if (title.includes("#")) return;
  const [question, format, ...extra] = title.split(/[?.] +/);
  if (!question || extra.length) return;
  const numeric =
    !format ||
    /^(?:responda (?:so|apenas|somente) com o (?:numero|valor|resultado)|(?:answer with|return|give) (?:just|only) the (?:number|value|result))$/.test(
      format,
    );
  const separator =
    /^(?:what|calculate|sum|count|average|mean|median|maximum|minimum|range|subtract) /.test(title) ||
    / column /.test(title)
      ? "."
      : ",";
  const columns = new Map<string, bigint[]>();
  let dates: string[] | undefined;
  for (const [i, name] of names.entries()) {
    if (name === "data" || name === "date") {
      if (dates) return;
      dates = rows.map((r) => r[i] ?? "");
      if (!dates.every(validDay) || new Set(dates).size !== dates.length) return;
    } else {
      const column: bigint[] = [];
      for (const row of rows) {
        const n = decimal(row[i] ?? "", separator);
        if (n === undefined) return;
        column.push(n);
      }
      columns.set(name, column);
    }
  }
  for (const [name, values] of columns) {
    const task = question
      .replace(/(?:^| )[\p{L}][\p{L}\d_-]*/gu, (word) => (word.trim() === name ? " #" : word))
      .trim();
    if (!task.includes("#")) continue;
    if (numeric) {
      const answer = aggregate(task, values, separator);
      if (answer !== undefined) return answer;
    }
    if (!dates) continue;
    const lookup = /^(?:qual (?:e )?o valor de|what is the value of) # (?:em|on) (\S+)$/.exec(task);
    if (lookup?.[1] && numeric) {
      const n = values[dates.indexOf(lookup[1])];
      if (n !== undefined) return render(n, 1n, separator);
    }
    const exists = /^(?:considerando (?:somente|apenas) a tabela, )?(?:ha|existe) valor de # (?:para|em) (\S+)$/.exec(
      task,
    );
    if (exists?.[1] && validDay(exists[1]) && (!format || /^responda (?:so|apenas|somente) sim ou nao$/.test(format)))
      return dates.includes(exists[1]) ? "Sim" : "Não";
    const change =
      /^(?:em que data|quando) (?:ocorreu|houve) a (primeira|ultima) (queda|alta|subida) de # (?:em relacao a|comparada com a) linha anterior$/.exec(
        task,
      );
    if (change) {
      const dateFormat =
        format &&
        /^responda (?:apenas|so|somente) com a data(?: no formato dd\/mm\/aaaa)?(?: ou nenhuma se nao houver (queda|alta|subida))?$/.exec(
          format,
        );
      if (format && (!dateFormat || (dateFormat[1] && dateFormat[1] !== change[2]))) return;
      let result: string | undefined;
      let previous: bigint | undefined;
      for (const [index, value] of values.entries()) {
        if (previous !== undefined && (change[2] === "queda" ? value < previous : value > previous)) {
          result = dates[index];
          if (change[1] === "primeira") break;
        }
        previous = value;
      }
      return result ?? "Nenhuma";
    }
  }
}
