import type { CraftFinding } from "./social-check";

/**
 * Deterministic Finance & Invoice QA Gate (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 * verifies integer-cent arithmetic on every invoice/quote, validates Brazilian CPF/CNPJ mod-11 check digits, blocks
 * billing paused clients, checks due dates (past/weekend), and confirms payment instructions are present.
 */

export interface FinancialLineItem {
  description: string;
  quantity: number;
  /** Unit price in major currency units (e.g., 1500.50). Converted to integer cents internally. */
  unit_price: number;
}

export interface FinancialDocInput {
  kind: "invoice" | "dunning" | "quote" | "report";
  client_status?: "active" | "paused" | "canceled";
  currency?: string;
  items?: FinancialLineItem[];
  discount?: number;
  tax?: number;
  claimed_subtotal?: number;
  claimed_total?: number;
  due_date?: string;
  today_iso?: string;
  tax_id?: string;
  payment_method?: string;
}

export interface FinancialDocResult {
  pass: boolean;
  score: number;
  computed: {
    subtotal: number | null;
    total: number | null;
    taxIdValid: boolean | null;
  };
  fixes: CraftFinding[];
  looks: CraftFinding[];
}

const toCents = (n: number) => Math.round(n * 100);
const fromCents = (c: number) => Math.round(c) / 100;

/** Validates Brazilian CPF (11 digits) or CNPJ (14 digits) via official mod-11 check digits. */
export function isValidBrazilTaxId(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 11) {
    if (/^(\d)\1{10}$/.test(digits)) return false;
    const nums = [...digits].map(Number);
    let sum = 0;
    for (let i = 0; i < 9; i++) sum += (nums[i] as number) * (10 - i);
    const d1 = ((sum * 10) % 11) % 10;
    if (d1 !== nums[9]) return false;
    sum = 0;
    for (let i = 0; i < 10; i++) sum += (nums[i] as number) * (11 - i);
    const d2 = ((sum * 10) % 11) % 10;
    return d2 === nums[10];
  }
  if (digits.length === 14) {
    if (/^(\d)\1{13}$/.test(digits)) return false;
    const nums = [...digits].map(Number);
    const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const w2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const check = (weights: number[]) => {
      let sum = 0;
      for (let i = 0; i < weights.length; i++) sum += (nums[i] as number) * (weights[i] as number);
      const rem = sum % 11;
      return rem < 2 ? 0 : 11 - rem;
    };
    return check(w1) === nums[12] && check(w2) === nums[13];
  }
  return false;
}

export function checkFinancialDoc(input: FinancialDocInput): FinancialDocResult {
  const fixes: CraftFinding[] = [];
  const looks: CraftFinding[] = [];

  // 1. Paused/canceled client billing guard
  if ((input.kind === "invoice" || input.kind === "dunning") && input.client_status === "paused") {
    fixes.push({
      level: "fix",
      code: "paused_client_blocked",
      message: "Client is marked paused — do NOT issue an invoice or automated charge without explicit owner approval.",
    });
  }
  if (input.kind === "invoice" && input.client_status === "canceled") {
    fixes.push({
      level: "fix",
      code: "canceled_client_blocked",
      message: "Client is canceled — do NOT issue a new invoice.",
    });
  }

  // 2. Integer-cent arithmetic verification
  let subtotalCents: number | null = null;
  let totalCents: number | null = null;
  const items = Array.isArray(input.items) ? input.items : [];
  if (items.length > 0) {
    subtotalCents = 0;
    items.forEach((item, idx) => {
      if (!item.description?.trim()) {
        fixes.push({ level: "fix", code: "empty_line_item", message: `Line item #${idx + 1} has no description.` });
      }
      if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
        fixes.push({ level: "fix", code: "invalid_quantity", message: `Line item #${idx + 1} quantity must be > 0.` });
      }
      if (!Number.isFinite(item.unit_price) || item.unit_price < 0) {
        fixes.push({
          level: "fix",
          code: "invalid_unit_price",
          message: `Line item #${idx + 1} unit_price cannot be negative.`,
        });
      }
      subtotalCents = (subtotalCents ?? 0) + Math.round(item.quantity * toCents(item.unit_price));
    });
    const discountCents = toCents(input.discount ?? 0);
    const taxCents = toCents(input.tax ?? 0);
    if (discountCents < 0) {
      fixes.push({ level: "fix", code: "negative_discount", message: "Discount must be >= 0." });
    }
    totalCents = subtotalCents - discountCents + taxCents;
    if (totalCents < 0) {
      fixes.push({ level: "fix", code: "negative_total", message: "Computed total is negative." });
    }
    if (typeof input.claimed_subtotal === "number" && Math.abs(toCents(input.claimed_subtotal) - subtotalCents) > 0) {
      fixes.push({
        level: "fix",
        code: "subtotal_mismatch",
        message: `Claimed subtotal (${input.claimed_subtotal}) does not match computed sum (${fromCents(subtotalCents)}).`,
      });
    }
    if (typeof input.claimed_total === "number" && Math.abs(toCents(input.claimed_total) - totalCents) > 0) {
      fixes.push({
        level: "fix",
        code: "total_mismatch",
        message: `Claimed total (${input.claimed_total}) does not match computed total (${fromCents(totalCents)}).`,
      });
    }
  } else if (input.kind === "invoice" || input.kind === "quote") {
    fixes.push({ level: "fix", code: "no_line_items", message: `${input.kind} has no line items.` });
  }

  // 3. Brazilian CPF/CNPJ validation
  let taxIdValid: boolean | null = null;
  if (input.tax_id?.trim()) {
    taxIdValid = isValidBrazilTaxId(input.tax_id);
    if (!taxIdValid) {
      fixes.push({
        level: "fix",
        code: "invalid_tax_id",
        message: "CPF/CNPJ failed mod-11 check digit validation. Verify the document number before issuing.",
      });
    }
  }

  // 4. Due date checks
  if (input.due_date?.trim()) {
    const dueMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.due_date.trim());
    if (!dueMatch) {
      fixes.push({ level: "fix", code: "invalid_due_date", message: "due_date must be formatted as YYYY-MM-DD." });
    } else {
      const due = new Date(Date.UTC(Number(dueMatch[1]), Number(dueMatch[2]) - 1, Number(dueMatch[3])));
      const todayStr = input.today_iso?.slice(0, 10) ?? new Date().toISOString().slice(0, 10);
      const todayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayStr);
      const today = todayMatch
        ? new Date(Date.UTC(Number(todayMatch[1]), Number(todayMatch[2]) - 1, Number(todayMatch[3])))
        : new Date();
      if (input.kind === "invoice" && due.getTime() < today.getTime()) {
        fixes.push({
          level: "fix",
          code: "due_date_in_past",
          message: `New invoice due_date (${input.due_date}) is in the past (today is ${todayStr}).`,
        });
      }
      const dow = due.getUTCDay();
      if (dow === 0 || dow === 6) {
        looks.push({
          level: "look",
          code: "weekend_due_date",
          message: `due_date (${input.due_date}) falls on a weekend; consider moving to the next business day.`,
        });
      }
    }
  } else if (input.kind === "invoice") {
    fixes.push({ level: "fix", code: "missing_due_date", message: "Invoice is missing a due_date." });
  }

  // 5. Payment instructions check
  if ((input.kind === "invoice" || input.kind === "dunning") && !input.payment_method?.trim()) {
    fixes.push({
      level: "fix",
      code: "missing_payment_method",
      message: "Specify clear payment instructions (PIX key, boleto/payment link, or bank details).",
    });
  }

  const score = Math.max(0, 100 - fixes.length * 25 - looks.length * 8);
  return {
    pass: fixes.length === 0,
    score,
    computed: {
      subtotal: subtotalCents === null ? null : fromCents(subtotalCents),
      total: totalCents === null ? null : fromCents(totalCents),
      taxIdValid,
    },
    fixes,
    looks,
  };
}
