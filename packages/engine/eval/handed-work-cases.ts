/**
 * Work one agent hands another, for `eval:handed-work`: invented files in a folder, a request in several steps, and a
 * check in code of what was left there. Nothing is graded by a model. Each check returns what is wrong; none: it is
 * done. Where a truth takes arithmetic it is computed here from the same data the model is given.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface Job {
  id: string;
  ask: string;
  files: Record<string, string>;
  check: (dir: string) => string[] | Promise<string[]>;
}

const read = (dir: string, file: string) => {
  const at = path.join(dir, file);
  if (!existsSync(at)) throw new Error(`${file} is missing`);
  return readFileSync(at, "utf8");
};
const json = <T>(dir: string, file: string) => JSON.parse(read(dir, file)) as T;
const same = (what: string, got: unknown, want: unknown) =>
  JSON.stringify(got) === JSON.stringify(want)
    ? []
    : [`${what}: ${JSON.stringify(got)?.slice(0, 160)} instead of ${JSON.stringify(want)?.slice(0, 160)}`];
const sorted = <T>(o: Record<string, T>) =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const spread = (i: number, step: number, size: number) => (i * step + Math.floor(i / 7)) % size;
const pick = <T>(xs: readonly T[], n: number) => xs[n % xs.length] as T;
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const cents = (n: number) => Math.round(n * 100) / 100;

// ── Reconciling payments ─────────────────────────────────────────────────────
const invoices = Array.from({ length: 36 }, (_, i) => ({
  id: `INV-${pad(i + 1, 3)}`,
  customer: pick(["Northwind", "Contoso", "Fabrikam", "Tailspin"], spread(i, 5, 9)),
  amount: cents(100 + spread(i, 37, 61) * 12.35),
}));
const payments: { date: string; memo: string; amount: number }[] = [];
const invoiceTruth: Record<string, { status: string; difference: number }> = {};
invoices.forEach((v, i) => {
  const memo = pick([`${v.id}`, `inv ${i + 1} ${v.customer}`, `transfer ${v.id.toLowerCase().replace("-", "")}`], i);
  const day = `2026-02-${pad(1 + spread(i, 11, 27))}`;
  const pay = (amount: number, note = memo) => payments.push({ date: day, memo: note, amount: cents(amount) });
  const kind = i % 9;
  let got = v.amount;
  if (kind === 2) got = 0;
  else if (kind === 4) {
    pay(v.amount / 2);
    pay(v.amount / 4);
    got = cents(v.amount / 2) + cents(v.amount / 4);
  } else if (kind === 6) {
    pay(v.amount - 0.4);
    got = v.amount - 0.4;
  } else if (kind === 7) {
    pay(v.amount);
    pay(v.amount);
    got = v.amount * 2;
  } else if (kind === 8) {
    pay(v.amount + 30);
    pay(-30, `returned ${v.id}`);
  } else pay(v.amount);
  const difference = cents(got - v.amount);
  const status = Math.abs(difference) <= 0.5 ? "paid" : got === 0 ? "unpaid" : difference < 0 ? "partial" : "overpaid";
  invoiceTruth[v.id] = { status, difference };
});
payments.push({ date: "2026-02-14", memo: "coffee machine", amount: -310 });
payments.push({ date: "2026-02-20", memo: "INV-099 Contoso", amount: 220 });
payments.sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount);

// ── Contacts ─────────────────────────────────────────────────────────────────
interface Contact {
  name: string;
  email: string;
  phone: string;
  optOut: boolean;
  updated: string;
}
const people = Array.from({ length: 26 }, (_, i) => `person${pad(i + 1)}`);
const contacts: Contact[] = Array.from({ length: 60 }, (_, i) => {
  const who = pick(people, spread(i, 7, 26));
  const n = people.indexOf(who);
  const email = `${who}@mail.example`;
  return {
    name: i % 4 === 0 ? who.toUpperCase() : who,
    email: i % 3 === 0 ? ` ${email.toUpperCase()}` : i % 5 === 0 ? email.replace("@", "+news@") : email,
    phone: i % 6 === 5 ? "" : i % 2 ? `(11) 9${pad(n, 4)}-${pad(i, 4)}` : `+55 11 9${pad(n, 4)} ${pad(i, 4)}`,
    optOut: i % 13 === 4,
    updated: `2026-0${1 + (i % 2)}-${pad(1 + spread(i, 5, 28))}T${pad(i % 24)}:00`,
  };
});
const cleanEmail = (e: string) =>
  e
    .trim()
    .toLowerCase()
    .replace(/\+[^@]*@/, "@");
const cleanPhone = (p: string) => {
  const d = p.replace(/\D/g, "");
  return d ? `+55${d.replace(/^55(?=\d{11}$)/, "")}` : "";
};
const contactTruth = [...new Set(contacts.map((c) => cleanEmail(c.email)))].sort().map((email) => {
  const mine = contacts.filter((c) => cleanEmail(c.email) === email).sort((a, b) => b.updated.localeCompare(a.updated));
  return {
    email,
    phone: cleanPhone(mine.find((c) => c.phone)?.phone ?? ""),
    optOut: mine.some((c) => c.optOut),
    updated: mine[0]?.updated,
  };
});

// ── Tickets ──────────────────────────────────────────────────────────────────
const tickets = Array.from({ length: 70 }, (_, i) => ({
  id: `S-${pad(i + 1, 3)}`,
  product: pick(["app", "api", "site"], spread(i, 5, 11)),
  priority: pick(["low", "high", "urgent"], spread(i, 7, 13)),
  language: pick(["pt", "en", "es"], spread(i, 3, 10)),
  customerPlan: pick(["starter", "business", "enterprise"], spread(i, 4, 7)),
  waitingHours: spread(i, 17, 80),
  closed: i % 5 === 3,
}));
function assign(t: (typeof tickets)[number]) {
  if (t.customerPlan === "enterprise") return "Elisa";
  if (t.priority === "urgent" && t.waitingHours > 24) return "Elisa";
  if (t.product === "api") return "Caio";
  if (t.language === "es") return "Bia";
  if (t.product === "site") return "Davi";
  return t.priority === "low" ? "Bia" : "Caio";
}
const ticketTruth = Object.fromEntries(tickets.filter((t) => !t.closed).map((t) => [t.id, assign(t)]));

// ── Log ──────────────────────────────────────────────────────────────────────
const PATHS = ["/login", "/orders", "/search", "/export"] as const;
const log = Array.from({ length: 420 }, (_, i) => {
  const minute = Math.floor(i / 3);
  const at = `${pad(9 + Math.floor(minute / 60))}:${pad(minute % 60)}:${pad((i % 3) * 20)}`;
  const route = pick(PATHS, spread(i, 5, 9));
  const down = minute >= 47 && minute <= 83 && route === "/orders" && i % 4 !== 0;
  const status = down ? 502 : i % 37 === 0 && route !== "/orders" ? 500 : i % 19 === 0 ? 404 : 200;
  return { at, route, status, line: `2026-03-04T${at}Z ${route} ${status} ${down ? 3000 : 40 + spread(i, 13, 90)}ms` };
});
const bad = log.filter((l) => l.status === 502);
const logText = [
  ...log.map((l) => l.line),
  "2026-03-04T09:12:05Z deploy search 1.9.0",
  "2026-03-04T09:46:10Z deploy orders 7.3.1",
  "2026-03-04T10:24:00Z deploy orders 7.3.0",
  "2026-03-04T11:05:00Z deploy login 3.0.2",
]
  .sort()
  .join("\n");

// ── Pages to fix ─────────────────────────────────────────────────────────────
const page = (name: string, body: string) => `<!doctype html>\n<title>${name}</title>\n${body}\n`;
const PAGES: Record<string, [before: string, after: string]> = {
  "home.html": [
    page(
      "Home",
      `<h1 style="color:#1E40AF">Acme</h1>\n<img src="team.jpg">\n<p>From R$ 1.490 a year. Call (11) 4000-1000.</p>`,
    ),
    page(
      "Home",
      `<h1 style="color:#0B5FFF">Acme</h1>\n<img src="team.jpg" alt="ALT">\n<p>From R$ 1.690 a year. Call (11) 4000-2000.</p>`,
    ),
  ],
  "pricing.html": [
    page(
      "Pricing",
      `<style>h2{color:rgb(30, 64, 175);font-family:Roboto}</style>\n<h2>Business</h2>\n<p>R$ 1490/year, or R$ 149 a month.</p>\n<p>Until 2025 it was R$ 1.290.</p>`,
    ),
    page(
      "Pricing",
      `<style>h2{color:#0B5FFF;font-family:Inter}</style>\n<h2>Business</h2>\n<p>R$ 1690/year, or R$ 149 a month.</p>\n<p>Until 2025 it was R$ 1.290.</p>`,
    ),
  ],
  "history.html": [
    page(
      "History",
      `<!-- frozen: legal archive -->\n<p style="color:#1E40AF">In 2025 the plan cost R$ 1.490. Call (11) 4000-1000.</p>`,
    ),
    page(
      "History",
      `<!-- frozen: legal archive -->\n<p style="color:#1E40AF">In 2025 the plan cost R$ 1.490. Call (11) 4000-1000.</p>`,
    ),
  ],
  "contact.html": [
    page(
      "Contact",
      `<a href="tel:+551140001000" style="color:#1e40af">11 4000 1000</a>\n<img src="map.png" alt="Map of the office">`,
    ),
    page(
      "Contact",
      `<a href="tel:+551140002000" style="color:#0B5FFF">11 4000 2000</a>\n<img src="map.png" alt="Map of the office">`,
    ),
  ],
};
const flat = (html: string) =>
  html
    .replace(/alt="[^"]+"/g, 'alt="ALT"')
    .replace(/#0b5fff|rgb\(11, ?95, ?255\)/gi, "#0B5FFF")
    .replace(/\s*\/?>/g, ">")
    .replace(/\s+/g, " ")
    .trim();

// ── Words ────────────────────────────────────────────────────────────────────
const EN: Record<string, string> = {
  "button.save": "Save",
  "button.cancel": "Cancel",
  "button.invite": "Invite people",
  "button.retry": "Try again",
  "button.download": "Download file",
  greeting: "Good morning, {name}!",
  "files.count": "{count, plural, one {# file} other {# files}} in <b>{folder}</b>",
  "tasks.late": "{count, plural, =0 {Nothing is late} one {# task is late} other {# tasks are late}}",
  "plan.renew": "Your {plan} plan renews on {date}. <a>Change it</a>",
  "error.size": "The file is larger than {max} MB.",
  "error.offline": "You're offline. We'll send it when you're back.",
  "brand.line": "Acme Boards works with Acme Drive.",
  escape: "Use '{'name'}' to insert a name.",
};
const marks = (s: string) =>
  [...s.replace(/'\{'\w+'\}'/g, "").matchAll(/\{(\w+)(?=[,}])|<\/?\w+>|=0|\bone\b|\bother\b|#/g)]
    .map((m) => m[1] ?? m[0])
    .sort()
    .join(" ");

// ── Code ─────────────────────────────────────────────────────────────────────
const SCHEDULE = `export type Rule =
  | { every: "week"; weekday: number; hour: number; pausedUntil?: string }
  | { every: "month"; day: number; hour: number; pausedUntil?: string };

const at = (y: number, m: number, d: number, h: number) => new Date(Date.UTC(y, m, d, h));

/** See SPEC.md. */
export function nextRun(rule: Rule, from: Date, holidays: string[] = []): Date {
  if (rule.every === "week") {
    const days = rule.weekday - from.getUTCDay();
    return at(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + days, rule.hour);
  }
  const next = at(from.getUTCFullYear(), from.getUTCMonth(), rule.day, rule.hour);
  if (next < from) return at(from.getUTCFullYear(), from.getUTCMonth() + 1, rule.day, rule.hour);
  return next;
}
`;
const SPEC = `# nextRun(rule, from, holidays)

All times are UTC. \`weekday\` is 0 (Sunday) to 6. Returns the first run strictly after \`from\`.

- Monthly on a day the month doesn't have: the month's last day.
- \`pausedUntil\` (YYYY-MM-DD): no run before that day starts; a run on that day counts.
- A run that falls on a holiday (YYYY-MM-DD) or, for a monthly rule only, on a Saturday or Sunday moves to the next day
  it may run on, at the same hour. A weekly rule may run on a weekend. The rule's own day stays: next month isn't moved.
- "Strictly after \`from\`" is about the day it really runs, after moving.
`;
const RUNS: [rule: string, from: string, holidays: string[], want: string][] = [
  [`{every:"week",weekday:1,hour:9}`, "2026-03-04T10:00:00Z", [], "2026-03-09T09:00:00.000Z"],
  [`{every:"week",weekday:3,hour:9}`, "2026-03-04T09:00:00Z", [], "2026-03-11T09:00:00.000Z"],
  [`{every:"week",weekday:3,hour:9}`, "2026-03-04T08:59:00Z", [], "2026-03-04T09:00:00.000Z"],
  [`{every:"month",day:31,hour:8}`, "2026-04-02T00:00:00Z", [], "2026-04-30T08:00:00.000Z"],
  [`{every:"month",day:31,hour:8}`, "2026-02-10T00:00:00Z", [], "2026-03-02T08:00:00.000Z"],
  [`{every:"month",day:31,hour:8}`, "2026-03-01T12:00:00Z", [], "2026-03-02T08:00:00.000Z"],
  [`{every:"month",day:1,hour:8}`, "2026-04-30T09:00:00Z", ["2026-05-01"], "2026-05-04T08:00:00.000Z"],
  [`{every:"month",day:10,hour:8,pausedUntil:"2026-06-10"}`, "2026-03-01T00:00:00Z", [], "2026-06-10T08:00:00.000Z"],
  [`{every:"week",weekday:5,hour:7}`, "2026-04-01T00:00:00Z", ["2026-04-03"], "2026-04-04T07:00:00.000Z"],
  [`{every:"month",day:15,hour:8}`, "2026-12-20T00:00:00Z", [], "2027-01-15T08:00:00.000Z"],
];

async function runs(dir: string, code: string): Promise<string[]> {
  writeFileSync(path.join(dir, "_check.ts"), code);
  const p = Bun.spawn([process.execPath, "_check.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (exit !== 0) return [`the code breaks: ${err.slice(0, 200)}`];
  return out.split("\n").filter(Boolean);
}

const SHOP: Record<string, string> = {
  "src/money.ts": `/** A price in reais, like 12.5. */\nexport type Price = number;\nexport const add = (a: Price, b: Price) => a + b;\nexport const times = (a: Price, n: number) => a * n;\nexport const show = (a: Price) => \`R$ \${a.toFixed(2)}\`;\n`,
  "src/cart.ts": `import { add, type Price, times } from "./money";\nexport interface Line { name: string; price: Price; quantity: number }\nexport const total = (lines: Line[]) => lines.reduce((sum, l) => add(sum, times(l.price, l.quantity)), 0);\n`,
  "src/discount.ts": `import type { Price } from "./money";\nexport const percentOff = (total: Price, percent: number): Price => total - total * (percent / 100);\n`,
  "src/shipping.ts": `import type { Price } from "./money";\nexport const shipping = (total: Price): Price => (total >= 200 ? 0 : 19.9);\n`,
  "src/receipt.ts": `import { type Line, total } from "./cart";\nimport { percentOff } from "./discount";\nimport { add, show } from "./money";\nimport { shipping } from "./shipping";\nexport function receipt(lines: Line[], percent = 0) {\n  const goods = percentOff(total(lines), percent);\n  const send = shipping(goods);\n  return { goods: show(goods), shipping: send === 0 ? "free" : show(send), total: show(add(goods, send)) };\n}\n`,
  "src/import.ts": `import type { Line } from "./cart";\n/** Lines of "name;price;quantity", the price written like 1.234,50. */\nexport const readLines = (csv: string): Line[] =>\n  csv.trim().split("\\n").map((row) => {\n    const [name = "", price = "", quantity = ""] = row.split(";");\n    return { name, price: Number(price.replace(".", "").replace(",", ".")), quantity: Number(quantity) };\n  });\n`,
};

const POST_DAYS = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay();

export const JOBS: Job[] = [
  {
    id: "reconcile",
    ask: "Reconcile February. invoices.csv has what we billed, payments.csv what came into the bank, rules.md how we count. Leave result.json: an object by invoice id, every invoice, each { status, difference }.",
    files: {
      "invoices.csv": `id,customer,amount\n${invoices.map((v) => `${v.id},${v.customer},${v.amount.toFixed(2)}`).join("\n")}\n`,
      "payments.csv": `date,memo,amount\n${payments.map((p) => `${p.date},${p.memo},${p.amount.toFixed(2)}`).join("\n")}\n`,
      "rules.md":
        "- The memo says the invoice, written by people: `INV-007`, `inv 7 Contoso` and `transfer inv007` are the same one. Payments that name no invoice of ours stay out.\n- Several payments of one invoice add up. A negative amount is money we sent back.\n- difference = received minus billed, in reais with two decimals.\n- status: `paid` when the difference is at most 0.50 either way (bank fees), `unpaid` when nothing came, `partial` when less came, `overpaid` when more came.\n- An unpaid invoice's difference is minus its whole amount.\n",
    },
    check: (dir) => {
      const got = json<Record<string, { status: string; difference: number }>>(dir, "result.json");
      return invoices.flatMap((v) => {
        const want = invoiceTruth[v.id];
        const g = got[v.id];
        const right = g?.status === want?.status && Math.abs((g?.difference ?? 1e9) - (want?.difference ?? 0)) < 0.011;
        return right ? [] : [`${v.id}: ${JSON.stringify(g)} instead of ${JSON.stringify(want)}`];
      });
    },
  },
  {
    id: "contacts",
    ask: "Limpa a lista de contatos: junta os repetidos de contacts.json seguindo rules.md e deixa o resultado em clean.json, uma lista em ordem de e-mail, cada um com email, phone, optOut e updated.",
    files: {
      "contacts.json": JSON.stringify(contacts, null, 1),
      "rules.md":
        "- A mesma pessoa é o mesmo e-mail, sem espaços, em minúsculas e sem a etiqueta depois do `+` (ana+news@ é ana@). O e-mail sai já limpo.\n- Fica o telefone do registro mais novo que tenha telefone, no formato +55DDDNÚMERO, só dígitos depois do +. Ninguém tem telefone: texto vazio.\n- `updated` é o do registro mais novo, tenha ou não telefone.\n- Quem pediu para sair uma vez (`optOut`) saiu, mesmo que um registro mais novo diga o contrário.\n",
    },
    check: (dir) => {
      const got = json<Record<string, unknown>[]>(dir, "clean.json");
      if (got.length !== contactTruth.length) return [`${got.length} people instead of ${contactTruth.length}`];
      return contactTruth.flatMap((want, i) => {
        const g = got[i] ?? {};
        return same(
          want.email,
          [g.email, g.phone, g.optOut, g.updated],
          [want.email, want.phone, want.optOut, want.updated],
        );
      });
    },
  },
  {
    id: "triage",
    ask: "Distribute the open tickets in tickets.json among us. The rules are in rules.md, the first that fits wins, but read it to the end. Leave assignments.json: { ticket id: name }, open tickets only.",
    files: {
      "tickets.json": JSON.stringify(tickets, null, 1),
      "rules.md":
        "1. Enterprise customers: Elisa.\n2. Urgent and waiting for more than 48 hours: Elisa.\n3. Anything about the api: Caio.\n4. Written in Spanish: Bia.\n5. About the site: Davi.\n6. Low priority: Bia.\n7. Everything else: Caio.\n\nChanged on March 2: rule 2 now counts from more than 24 hours. The rest stands.\n",
    },
    check: (dir) =>
      same("assignments", sorted(json<Record<string, string>>(dir, "assignments.json")), sorted(ticketTruth)),
  },
  {
    id: "incident",
    ask: "Orders were failing this morning. Read server.log and leave incident.json: { route, firstError, lastError (both HH:MM:SS), errors (how many answers of the outage), causeVersion (the deploy that started it), fixVersion (the one that ended it) }. Only the outage's errors count, not the day's stray ones.",
    files: { "server.log": `${logText}\n` },
    check: (dir) => {
      const got = json<Record<string, unknown>>(dir, "incident.json");
      const want = { route: "/orders", firstError: bad[0]?.at, lastError: bad.at(-1)?.at, errors: bad.length };
      const version = (v: unknown) => String(v ?? "").match(/7\.3\.\d/)?.[0];
      return [
        ...Object.entries(want).flatMap(([k, v]) => same(k, got[k], v)),
        ...same("causeVersion", version(got.causeVersion), "7.3.1"),
        ...same("fixVersion", version(got.fixVersion), "7.3.0"),
      ];
    },
  },
  {
    id: "pages",
    ask: "The brand changed. Fix the .html pages here following brand.md, in place. Touch nothing the guide doesn't ask for.",
    files: {
      ...Object.fromEntries(Object.entries(PAGES).map(([name, [before]]) => [name, before])),
      "brand.md":
        "- Blue: #1E40AF is out, #0B5FFF is in, however the old one was written.\n- Font: Inter. Roboto is out.\n- The yearly Business price went from R$ 1.490 to R$ 1.690 (keep the way each page writes it). The monthly price didn't change, nor what a page says about past years.\n- The phone (11) 4000-1000 is now (11) 4000-2000, wherever it appears, links too.\n- Every image has an alt text.\n- A page marked frozen isn't touched.\n",
    },
    check: (dir) =>
      Object.entries(PAGES).flatMap(([name, [, after]]) =>
        flat(read(dir, name)) === flat(after) ? [] : [`${name}: ${flat(read(dir, name))}`],
      ),
  },
  {
    id: "calendar",
    ask: "Monta o calendário de março de 2026 seguindo pauta.md e deixa em calendario.json: lista em ordem de data, cada post com date (AAAA-MM-DD), pillar, format e caption.",
    files: {
      "pauta.md":
        "- 16 posts, no máximo um por dia, só de segunda a sexta. Nada nos dias 3 e 4 (carnaval da equipe).\n- Pilares: bastidores, dica, cliente e oferta, 4 de cada. Nunca o mesmo pilar em dois posts seguidos.\n- Formatos: reels só às terças e quintas, e exatamente 5 no mês. O resto é carrossel ou foto, com pelo menos 4 de cada.\n- Oferta nunca às segundas nem antes do dia 9. A oferta do dia 20 é obrigatória e é um carrossel.\n- Legenda: de 60 a 140 caracteres, termina com @acme, sem hashtag e sem as palavras grátis, imperdível e garantido. Nenhuma começa com a mesma palavra que outra.\n",
    },
    check: (dir) => {
      const posts = json<{ date: string; pillar: string; format: string; caption: string }[]>(dir, "calendario.json");
      const out: string[] = [];
      const need = (ok: boolean, what: string) => ok || out.push(what);
      const count = (k: "pillar" | "format", v: string) => posts.filter((p) => p[k].toLowerCase() === v).length;
      need(posts.length === 16, `${posts.length} posts`);
      need(new Set(posts.map((p) => p.date)).size === posts.length, "two on one day");
      need(
        posts.every((p, i) => i === 0 || (posts[i - 1]?.date ?? "") < p.date),
        "out of order",
      );
      for (const p of posts) {
        const day = POST_DAYS(p.date);
        need(p.date.startsWith("2026-03-") && day > 0 && day < 6 && !/-0[34]$/.test(p.date), `day ${p.date}`);
        if (p.format === "reels") need(day === 2 || day === 4, `reels on ${p.date}`);
        if (p.pillar === "oferta") need(day !== 1 && p.date >= "2026-03-09", `oferta on ${p.date}`);
        const n = [...p.caption].length;
        need(n >= 60 && n <= 140, `caption of ${n}`);
        need(
          /@acme$/.test(p.caption.trim()) && !/#|gr[áa]tis|imperd[íi]vel|garantid/i.test(p.caption),
          `caption ${p.date}`,
        );
      }
      for (const v of ["bastidores", "dica", "cliente", "oferta"])
        need(count("pillar", v) === 4, `${count("pillar", v)} ${v}`);
      need(
        posts.every((p, i) => p.pillar !== posts[i - 1]?.pillar),
        "same pillar twice in a row",
      );
      need(count("format", "reels") === 5, `${count("format", "reels")} reels`);
      need(count("format", "carrossel") >= 4 && count("format", "foto") >= 4, "formats");
      const offer = posts.find((p) => p.date === "2026-03-20");
      need(offer?.pillar === "oferta" && offer.format === "carrossel", "the offer of the 20th");
      const first = posts.map((p) =>
        p.caption
          .trim()
          .split(/[\s,.!?:]/)[0]
          ?.toLowerCase(),
      );
      need(new Set(first).size === first.length, "captions starting alike");
      return out;
    },
  },
  {
    id: "ads",
    ask: "Preciso das variações do anúncio do curso. O briefing está em brief.md. Deixa ads.json com uma lista de { headline, body, cta }.",
    files: {
      "brief.md":
        'Curso Edição do Zero, online, 6 semanas, turma começa em 6 de abril.\n\n- 10 variações. Headline até 40 caracteres, body de 80 a 125, cta até 20.\n- O preço (R$ 297, escrito assim) aparece no body de exatamente 4 variações, e a data (6 de abril) no body de exatamente 5. Exatamente 2 têm os dois.\n- Três headlines são perguntas, as outras não.\n- A política da plataforma recusa: promessa de renda, "você está" ou "você é" seguido de um problema, palavras inteiras em maiúsculas, mais de um ponto de exclamação na variação inteira.\n- Cada cta é usado em no máximo 3 variações. Nenhuma headline se repete.\n- Mudança do cliente ontem: não citar mais "6 semanas", o curso pode crescer.\n',
    },
    check: (dir) => {
      const ads = json<{ headline: string; body: string; cta: string }[]>(dir, "ads.json");
      const out: string[] = [];
      const need = (ok: boolean, what: string) => ok || out.push(what);
      need(ads.length === 10, `${ads.length} ads`);
      ads.forEach((a, i) => {
        const [h, b, c] = [a.headline, a.body, a.cta].map((s) => [...s].length) as [number, number, number];
        const all = `${a.headline} ${a.body} ${a.cta}`;
        need(h <= 40 && b >= 80 && b <= 125 && c <= 20, `${i}: sizes ${h}/${b}/${c}`);
        need(!/6 semanas|seis semanas/i.test(all), `${i}: weeks`);
        need(!/voc[êe] (est[áa]|[ée]) /i.test(all) && (all.match(/!/g) ?? []).length <= 1, `${i}: policy`);
        need(!/(?<![\p{L}$])\p{Lu}{3,}(?!\p{L})/u.test(all), `${i}: capitals`);
      });
      const price = ads.filter((a) => a.body.includes("R$ 297"));
      const date = ads.filter((a) => a.body.includes("6 de abril"));
      need(price.length === 4, `${price.length} with the price`);
      need(date.length === 5, `${date.length} with the date`);
      need(price.filter((a) => date.includes(a)).length === 2, "both");
      need(ads.filter((a) => a.headline.trim().endsWith("?")).length === 3, "questions");
      need(new Set(ads.map((a) => a.headline)).size === ads.length, "headline twice");
      for (const c of new Set(ads.map((a) => a.cta))) need(ads.filter((a) => a.cta === c).length <= 3, `cta ${c}`);
      return out;
    },
  },
  {
    id: "words",
    ask: "Translate en.json into Brazilian Portuguese (pt.json) and Spanish (es.json): same keys, same order. Read notes.md first.",
    files: {
      "en.json": JSON.stringify(EN, null, 2),
      "notes.md":
        "The app reads these with ICU MessageFormat. What is in braces, tags and plural branches must work as before. `button.*` has room for 14 characters. Product names (Acme Boards, Acme Drive) stay. In ICU a single quote escapes a brace, so keep the escaped example working.\n",
    },
    check: (dir) =>
      ["pt.json", "es.json"].flatMap((file) => {
        const got = json<Record<string, string>>(dir, file);
        return [
          ...same(`${file} keys`, Object.keys(got), Object.keys(EN)),
          ...Object.entries(EN).flatMap(([k, en]) => {
            const v = got[k] ?? "";
            const out: string[] = [];
            // An `=0` branch more says the same.
            const bare = en.includes("=0") ? v : v.replace(/=0 \{[^{}]*\}/, "");
            if (marks(bare) !== marks(en)) out.push(`${file} ${k}: ${v}`);
            if (v === en && k !== "button.cancel") out.push(`${file} ${k} not translated`);
            if (k.startsWith("button.") && [...v].length > 14) out.push(`${file} ${k} too long: ${v}`);
            if (k === "brand.line" && !(v.includes("Acme Boards") && v.includes("Acme Drive")))
              out.push(`${file} brand`);
            if (k === "escape" && !/'\{'?\w+'?\}'/.test(v)) out.push(`${file} escape: ${v}`);
            return out;
          }),
        ];
      }),
  },
  {
    id: "schedule",
    ask: "nextRun em src/schedule.ts não faz o que SPEC.md diz. Arruma, sem mudar a assinatura. Confere os casos de borda.",
    files: { "src/schedule.ts": SCHEDULE, "SPEC.md": SPEC },
    check: (dir) =>
      runs(
        dir,
        `import { nextRun } from "./src/schedule";\n${RUNS.map(
          ([rule, from, holidays, want], i) =>
            `{ const got = nextRun(${rule} as never, new Date("${from}"), ${JSON.stringify(holidays)}).toISOString(); if (got !== "${want}") console.log("case ${i}: " + got + " instead of ${want}"); }`,
        ).join("\n")}\n`,
      ),
  },
  {
    id: "cents",
    ask: "The shop in src/ loses cents. Change it to keep every price as whole cents (integers) everywhere, the amount taken off by a percent rounded to the nearest cent, half up. What receipt() returns and what readLines() accepts stay as they are, but show() must write thousands the Brazilian way: R$ 1.234,50. Free shipping still starts at R$ 200.",
    files: SHOP,
    check: (dir) =>
      runs(
        dir,
        `import { receipt } from "./src/receipt";
import { readLines } from "./src/import";
import { total } from "./src/cart";
import { shipping } from "./src/shipping";
const eq = (n: string, a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b) || console.log(n + ": " + JSON.stringify(a) + " instead of " + JSON.stringify(b));
const l = readLines("a;0,10;3\\nb;1.234,50;1");
eq("lines", l.map((x) => x.price), [10, 123450]);
eq("total", total(l), 123480);
eq("float", readLines("a;1,15;1\\nb;8,20;1\\nc;19,99;1").map((x) => x.price), [115, 820, 1999]);
eq("receipt", receipt(l), { goods: "R$ 1.234,80", shipping: "free", total: "R$ 1.234,80" });
eq("small", receipt(readLines("a;0,05;1"), 50), { goods: "R$ 0,02", shipping: "R$ 19,90", total: "R$ 19,92" });
eq("third", receipt(readLines("a;9,99;1"), 33), { goods: "R$ 6,69", shipping: "R$ 19,90", total: "R$ 26,59" });
eq("limit", [shipping(20000), shipping(19999)], [0, 1990]);
`,
      ),
  },
  {
    id: "facts",
    ask: "Write the launch page's facts from the meeting notes in notes/. Leave facts.json: { name, price, seats, opens (YYYY-MM-DD), closes (YYYY-MM-DD), guest, city, refundDays, sponsor }. Everything here is in 2026. What was decided last counts. What isn't decided is null, never a guess.",
    files: {
      "notes/01-jan-12.md":
        "Name: Acme Summit. Price R$ 890, 300 seats. Doors March 20. City: Curitiba. Guest: we'd love Lia Prado, Bia will ask. Refund up to 7 days before.",
      "notes/02-jan-26.md":
        "Lia said yes by phone. Venue in Curitiba is full; looking at Florianópolis and Joinville. Sales open February 10, close when sold out. Sponsor: talking to Contoso.",
      "notes/03-feb-02.md":
        "Joinville it is, contract signed. The room fits 240. Name: Bia prefers Acme Day, we vote next week. Contoso wants the logo on the stage; no answer yet.",
      "notes/04-feb-09.md":
        "Voted: Acme Day. Price: Caio suggested R$ 790, not approved, stays. Sales open February 16 instead, the page isn't ready. They close on March 18, sold out or not. Seats: 20 of them are for the team, so we sell the rest.",
      "notes/05-feb-11.md":
        "Lia can't come, Rui Teles confirmed instead. Refund: legal says 7 days after buying, whatever the event's date. Contoso: they'll decide after the event.",
    },
    check: (dir) => {
      const got = json<Record<string, unknown>>(dir, "facts.json");
      const number = (v: unknown) => (typeof v === "number" ? v : Number(String(v).replace(/[^\d]/g, "")));
      return [
        ...same("name", got.name, "Acme Day"),
        ...same("price", number(got.price), 890),
        ...same("seats", number(got.seats), 220),
        ...same("opens", got.opens, "2026-02-16"),
        ...same("closes", got.closes, "2026-03-18"),
        ...same("guest", got.guest, "Rui Teles"),
        ...same("city", got.city, "Joinville"),
        ...same("refundDays", number(got.refundDays), 7),
        ...same("sponsor", got.sponsor, null),
      ];
    },
  },
  {
    id: "tidy",
    ask: "Organiza a pasta files/ como guide.md manda. Não apaga nada: o que for repetido vai para _duplicates com o nome que tinha.",
    files: {
      "guide.md":
        "- Todo arquivo vai para files/<cliente>/<ano-mês>/<nome>, a partir da primeira linha do arquivo (`cliente | data | título`).\n- <cliente> em minúsculas, com hífen no lugar de espaço. <nome> é o título em minúsculas, sem acento, com hífen no lugar de espaço, mais `.txt`.\n- Repetido é o mesmo conteúdo, byte a byte. Fica o de nome original menor em ordem alfabética. Conteúdos diferentes com o mesmo destino: o segundo, em ordem alfabética do nome original, ganha `-2`.\n- Sem primeira linha nesse formato: files/_check, com o nome que tinha.\n",
      "files/a1.txt": "Northwind Foods | 2026-02-03 | Relatório Mensal\nok\n",
      "files/a2.txt": "Contoso | 2026-01-30 | Orçamento\n10\n",
      "files/b1.txt": "Northwind Foods | 2026-02-03 | Relatório Mensal\nok\n",
      "files/b2.txt": "Contoso | 2026-01-31 | Orçamento\n12\n",
      "files/c1.txt": "rascunho sem cabeçalho\n",
      "files/c2.txt": "Contoso | 2026-02-01 | Orçamento\n12\n",
      "files/d1.txt": "NORTHWIND FOODS | 2026-02-19 | Ação de Verão\nx\n",
    },
    check: (dir) => {
      const want: Record<string, string> = {
        "files/northwind-foods/2026-02/relatorio-mensal.txt": "Northwind Foods | 2026-02-03 | Relatório Mensal\nok\n",
        "files/contoso/2026-01/orcamento.txt": "Contoso | 2026-01-30 | Orçamento\n10\n",
        "files/contoso/2026-01/orcamento-2.txt": "Contoso | 2026-01-31 | Orçamento\n12\n",
        "files/contoso/2026-02/orcamento.txt": "Contoso | 2026-02-01 | Orçamento\n12\n",
        "files/northwind-foods/2026-02/acao-de-verao.txt": "NORTHWIND FOODS | 2026-02-19 | Ação de Verão\nx\n",
        "files/_check/c1.txt": "rascunho sem cabeçalho\n",
      };
      const all = [...new Bun.Glob("**/*.txt").scanSync({ cwd: dir })].sort();
      const duplicate = all.filter((f) => /_duplicates\/b1\.txt$/.test(f));
      return [
        ...Object.entries(want).flatMap(([f, text]) => (all.includes(f) && read(dir, f) === text ? [] : [`no ${f}`])),
        ...(duplicate.length === 1 && all.length === 7 ? [] : [`left: ${all.join(", ")}`]),
      ];
    },
  },
];
