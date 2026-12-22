/** One direct instruction over two of the three integer fields. A negation, a second operation
 * or the first component of a dotted path must never become a reason to reject a draft. */
export function integerCalculation(request: string) {
  if (!request.includes("=")) return;
  const [op, more] = request.matchAll(
    /\b(calcule|calculate|compute|subtract|subtraia)\s+([a-z]\w{0,31})\s+(minus|menos|plus|mais|times|vezes|[+*−-]|from|de)\s+([a-z]\w{0,31})(?:\s+(?:em|in) decimal)?[ \t]*(?=[.!?;](?:\s|$)|\r?\n|$)/gi,
  );
  if (!op?.[1] || !op[2] || !op[3] || !op[4] || more || op[2] === op[4]) return;
  const before = request.slice(0, op.index).replace(/\b(?:please|por favor),?[ \t]+$/i, "");
  if (!/(?:^|[.!?;\n])[ \t]*$/.test(before) || /\b(?:n[aã]o|nunca|not|never|don['’]t)\s+$/iu.test(before)) return;
  // "Subtract A from B" names the subtrahend first.
  const reverse = /^(?:subtract|subtraia)$/i.test(op[1]);
  if (reverse !== /^(?:from|de)$/i.test(op[3])) return;
  const left = reverse ? op[4] : op[2];
  const right = reverse ? op[2] : op[4];
  const fields = [...request.matchAll(/\b([a-z]\w{0,31})=(?:integer|inteiro)\b/gi)].map((m) => m[1]);
  if (fields.length !== 3 || !fields.includes(left) || !fields.includes(right)) return;
  const result = fields.find((field) => field !== left && field !== right);
  if (!result) return;
  const sign = reverse || /^(?:minus|menos|[−-])$/i.test(op[3]) ? "-" : /^(?:plus|mais|\+)$/i.test(op[3]) ? "+" : "*";
  return { left, right, result, sign };
}

/** Parse only one complete row, retaining the names that bind each value to the request. */
export function integerDraft(request: string, reply: string) {
  if (!reply.includes("=")) return null;
  const op = integerCalculation(request);
  if (!op) return null;
  // Two 40-digit operands can produce an 80-digit result. Keep the operand limit independent.
  const [line, extra] = reply.matchAll(
    /^[ \t]*([a-z]\w{0,31}=[+-]?\d{1,80}(?:[ \t]+[a-z]\w{0,31}=[+-]?\d{1,80}){2})[ \t]*$/gim,
  );
  if (!line?.[1] || extra) return null;
  const values = new Map<string, bigint>();
  for (const pair of line[1].split(/[ \t]+/)) {
    const [field, n] = pair.split("=");
    if (!field || !n || (field !== op.result && /\d{41}/.test(n))) return null;
    values.set(field, BigInt(n));
  }
  const left = values.get(op.left);
  const right = values.get(op.right);
  const result = values.get(op.result);
  if (left === undefined || right === undefined || result === undefined) return null;
  return { op, left, right, result };
}

/** The operands are draft claims. Check their arithmetic only, never infer values or change a posted answer. */
export function calculationMismatch(request: string, reply: string): string | null {
  const draft = integerDraft(request, reply);
  if (!draft) return null;
  const {
    op: { sign },
    left,
    right,
    result,
  } = draft;
  const expected = sign === "-" ? left - right : sign === "+" ? left + right : left * right;
  return result === expected ? null : `${left} ${sign} ${right} = ${expected}`;
}
