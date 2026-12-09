/**
 * `web_fetch` on long pages, before and after it read them in parts (ADR 0109, addendum 2026-12-09): the same
 * questions on real public pages, answered by a real model whose only tool is `web_fetch`, once with the tool as it is
 * at `--before` (default origin/main, taken from git as it was) and once with this checkout's. Most answers sit past
 * the first 20,000 characters of their page; two sit inside them, so a regression on short reads shows too.
 *
 * Per side: answers right, answers right with the fact in what the tool returned (grounded, not remembered), tool
 * calls, the model's input and output tokens, and the time. A case whose fact moved on its page is reported and left
 * out, never counted.
 *
 *   bun --env-file=.env packages/engine/eval/web-fetch.ts [--repeat N] [--model gemini-4-hydrogen | gpt-6.1-terra] [--only id,id]
 *
 * Needs the internet and the model's key: `GEMINI_API_KEY`, or `OPENAI_API_KEY` for a GPT model. The report goes to `eval/out/web-fetch-*.json`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolContext, ToolDefinition, ToolSource } from "../src/tools/types";

interface Case {
  id: string;
  url: string;
  question: string;
  /** What the right answer says (any of them, case-insensitive). */
  accept: RegExp[];
  /** The fact as the page writes it: where it sits decides `deep`, and whether a tool result carried it. */
  fact: string;
}

const CASES: Case[] = [
  {
    id: "postgres-toast",
    url: "https://www.postgresql.org/docs/current/sql-createtable.html",
    question: "What is the default value, in bytes, of the toast_tuple_target storage parameter?",
    accept: [/\b2,?040\b/],
    fact: "with the default block size will be 2040 bytes",
  },
  {
    id: "python-int-digits",
    url: "https://docs.python.org/3/library/stdtypes.html",
    question:
      "What is the lowest limit that can be configured for the integer string conversion length limitation, in digits?",
    accept: [/\b640\b/],
    fact: "The lowest limit that can be configured is 640 digits",
  },
  {
    id: "go-constants",
    url: "https://go.dev/ref/spec",
    question: "With at least how many bits must every implementation represent integer constants?",
    accept: [/\b256\b/],
    fact: "Represent integer constants with at least 256 bits",
  },
  {
    id: "rust-leak",
    url: "https://doc.rust-lang.org/std/string/struct.String.html",
    question: "Since which Rust version is the String::leak method stable?",
    accept: [/\b1\.72(\.0)?\b/],
    fact: "1.72.0 · Source",
  },
  {
    id: "rfc9110-uri-length",
    url: "https://www.rfc-editor.org/rfc/rfc9110.html",
    question: "What minimum URI length, in octets, is it RECOMMENDED that all senders and recipients support?",
    accept: [/\b8,?000\b/],
    fact: "URIs with lengths of 8000 octets",
  },
  {
    id: "rust-survey",
    url: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
    question:
      "In the 2025 Stack Overflow Developer Survey, what percentage of respondents had recently done extensive development in Rust?",
    accept: [/\b14\.8\b/],
    fact: "14.8% of respondents",
  },
  {
    id: "sqlite-negative-limit",
    url: "https://www.sqlite.org/lang_select.html",
    question: "In SQLite, what happens when the LIMIT expression of a SELECT evaluates to a negative value?",
    accept: [/no upper bound/i, /no limit/i, /all (the )?rows/i, /unlimited/i, /not limited/i],
    fact: "then there is no upper bound on the number of rows returned",
  },
  {
    id: "rfc9110-421-section",
    url: "https://www.rfc-editor.org/rfc/rfc9110.html",
    question: "Which section number of this RFC defines the 421 Misdirected Request status code?",
    accept: [/\b15\.5\.20\b/],
    fact: "15.5.20. 421 Misdirected Request",
  },
  {
    id: "node-windowshide",
    url: "https://nodejs.org/api/child_process.html",
    question: "In which Node.js version did exec() start supporting the windowsHide option?",
    accept: [/\bv?8\.8\.0\b/],
    fact: "The windowsHide option is supported now",
  },
];

/** Where the tool cut a page before: past this, a fact is "deep". */
const OLD_CUT = 20_000;
const MAX_TURNS = 8;

const SYSTEM = `You answer one question about one web page. Use the web_fetch tool to read the page at the address you are given; you may call it more than once. Answer only from what the page says: if you can't find it on the page, answer NOT FOUND rather than from memory. End with one line: "ANSWER: <the answer>".`;

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

type Side = "before" | "after";

/** The tool source at `ref` as git has it, its imports pointed at this checkout's unchanged modules. */
async function beforeSource(ref: string, outDir: string): Promise<ToolSource> {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const old = execFileSync("git", ["show", `${ref}:packages/engine/src/web-tools.ts`], { cwd: root, encoding: "utf8" });
  const file = path.join(outDir, "web-tools.before.ts");
  writeFileSync(file, old.replace(/from "\.\/([^"]+)"/g, 'from "../../src/$1"'));
  const mod = (await import(file)) as { createWebToolSource: (deps?: object) => ToolSource };
  return mod.createWebToolSource({});
}

async function afterSource(): Promise<ToolSource> {
  const mod = await import("../src/web-tools");
  return mod.createWebToolSource({});
}

interface Turn {
  role: "user" | "model";
  parts: Array<Record<string, unknown>>;
}

interface GeminiAnswer {
  candidates?: Array<{ content?: Turn }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

/** One model's turn: the calls it asked for, or its answer, and what the turn cost in tokens. */
interface Step {
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** A conversation with one model through its own API: what it says next, and the tool results given back. */
interface Chat {
  next(): Promise<Step>;
  give(results: Array<{ id: string; name: string; content: string }>): void;
}

async function post<T>(url: string, headers: Record<string, string>, body: unknown, label: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (res.ok) return (await res.json()) as T;
    const text = await res.text();
    // A spent quota won't come back in a minute: say so at once.
    const spent = /exceeded your current quota|insufficient_quota/i.test(text);
    if (!spent && (res.status === 429 || res.status >= 500) && attempt < 5) {
      await Bun.sleep(2000 * 2 ** attempt);
      continue;
    }
    throw new Error(`${label} ${res.status}: ${text.slice(0, 300)}`);
  }
}

function geminiChat(model: string, key: string, question: string, tool: ToolDefinition): Chat {
  const contents: Turn[] = [{ role: "user", parts: [{ text: question }] }];
  return {
    async next() {
      const out = await post<GeminiAnswer>(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { "x-goog-api-key": key },
        {
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents,
          tools: [
            {
              functionDeclarations: [
                { name: tool.name, description: tool.description, parametersJsonSchema: tool.inputSchema },
              ],
            },
          ],
        },
        "gemini",
      );
      const content = out.candidates?.[0]?.content;
      const parts = content?.parts ?? [];
      if (parts.length > 0) contents.push({ role: "model", parts });
      const usage = out.usageMetadata;
      return {
        calls: parts
          .filter((p) => p.functionCall)
          .map((p, i) => {
            const call = p.functionCall as { name: string; args?: Record<string, unknown> };
            return { id: String(i), name: call.name, args: call.args ?? {} };
          }),
        text: parts
          .map((p) => (typeof p.text === "string" && !p.thought ? p.text : ""))
          .join("")
          .trim(),
        inputTokens: usage?.promptTokenCount ?? 0,
        outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
      };
    },
    give(results) {
      contents.push({
        role: "user",
        parts: results.map((r) => ({ functionResponse: { name: r.name, response: { content: r.content } } })),
      });
    },
  };
}

interface OpenAiAnswer {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function openAiChat(model: string, key: string, question: string, tool: ToolDefinition): Chat {
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: SYSTEM },
    { role: "user", content: question },
  ];
  return {
    async next() {
      const out = await post<OpenAiAnswer>(
        "https://api.openai.com/v1/chat/completions",
        { authorization: `Bearer ${key}` },
        {
          model,
          // Chat Completions takes function tools only with reasoning off (OpenAI's answer for GPT-6.x).
          reasoning_effort: "none",
          messages,
          tools: [
            {
              type: "function",
              function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
            },
          ],
        },
        "openai",
      );
      const message = out.choices?.[0]?.message ?? {};
      messages.push({ role: "assistant", ...message });
      return {
        calls: (message.tool_calls ?? []).map((c) => ({
          id: c.id,
          name: c.function.name,
          args: JSON.parse(c.function.arguments || "{}") as Record<string, unknown>,
        })),
        text: (message.content ?? "").trim(),
        inputTokens: out.usage?.prompt_tokens ?? 0,
        outputTokens: out.usage?.completion_tokens ?? 0,
      };
    },
    give(results) {
      for (const r of results) messages.push({ role: "tool", tool_call_id: r.id, content: r.content });
    },
  };
}

/** The model's API by its name: GPT models on OpenAI's (`OPENAI_API_KEY`), the rest on Gemini's (`GEMINI_API_KEY`). */
function chatFor(model: string, question: string, tool: ToolDefinition): Chat {
  const openAi = /^(gpt|o\d)/.test(model);
  const key = openAi ? process.env.OPENAI_API_KEY : process.env.GEMINI_API_KEY;
  if (!key) throw new Error(`${openAi ? "OPENAI_API_KEY" : "GEMINI_API_KEY"} is needed for ${model}`);
  return openAi ? openAiChat(model, key, question, tool) : geminiChat(model, key, question, tool);
}

interface RunResult {
  id: string;
  side: Side;
  deep: boolean;
  correct: boolean;
  grounded: boolean;
  answer: string;
  calls: Array<Record<string, unknown>>;
  resultChars: number;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

async function runCase(c: Case, side: Side, tool: ToolDefinition, model: string): Promise<RunResult> {
  const ctx = {
    orgId: `eval-${side}-${crypto.randomUUID()}`,
    agentId: "eval",
    runId: "eval",
  } as unknown as ToolContext;
  const chat = chatFor(model, `Page: ${c.url}\nQuestion: ${c.question}`, tool);
  const calls: Array<Record<string, unknown>> = [];
  let resultChars = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let grounded = false;
  let answer = "";
  const start = performance.now();
  const fold = (s: string) => s.replace(/\s+/g, " ");
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const step = await chat.next();
    inputTokens += step.inputTokens;
    outputTokens += step.outputTokens;
    if (step.calls.length === 0) {
      answer = step.text;
      break;
    }
    const results: Array<{ id: string; name: string; content: string }> = [];
    for (const call of step.calls) {
      calls.push(call.args);
      const result = await tool.execute(call.args, ctx);
      resultChars += result.content.length;
      if (fold(result.content).includes(fold(c.fact))) grounded = true;
      results.push({ id: call.id, name: call.name, content: result.content });
    }
    chat.give(results);
  }
  const final = /ANSWER:\s*(.+)/i.exec(answer)?.[1] ?? answer;
  const correct = !/NOT FOUND/i.test(final) && c.accept.some((re) => re.test(final));
  return {
    id: c.id,
    side,
    deep: false,
    correct,
    grounded: correct && grounded,
    answer: final.slice(0, 300),
    calls,
    resultChars,
    inputTokens,
    outputTokens,
    ms: Math.round(performance.now() - start),
  };
}

async function main() {
  const model = arg("model") ?? "gemini-4-hydrogen";
  const repeat = Number(arg("repeat") ?? 3);
  const only = arg("only")?.split(",");
  const ref = arg("before") ?? "origin/main";
  const outDir = path.join(import.meta.dir, "out");
  mkdirSync(outDir, { recursive: true });

  const ctx = { orgId: "eval-check", agentId: "eval", runId: "eval" } as unknown as ToolContext;
  const sources: Record<Side, ToolSource> = { before: await beforeSource(ref, outDir), after: await afterSource() };
  const tools = {} as Record<Side, ToolDefinition>;
  for (const side of ["before", "after"] as const) {
    const found = (await sources[side].tools(ctx)).find((t) => t.name === "web_fetch");
    if (!found) throw new Error(`${side}: no web_fetch`);
    tools[side] = found;
  }

  // Where each fact sits today, read once with the new tool's whole-page lines.
  const cases: Array<Case & { deep: boolean }> = [];
  for (const c of CASES.filter((c) => !only || only.includes(c.id))) {
    const whole = await tools.after.execute({ url: c.url, find: c.fact }, ctx);
    const first = await tools.before.execute({ url: c.url }, ctx);
    const inOld = first.content.replace(/\s+/g, " ").includes(c.fact.replace(/\s+/g, " "));
    const found = !whole.isError && !/^Page: .*\nNothing on this page says/.test(whole.content);
    if (!found) {
      console.log(`SKIP ${c.id}: its fact is no longer on ${c.url}`);
      continue;
    }
    cases.push({ ...c, deep: !inOld });
    console.log(`${c.id}: fact ${inOld ? "inside" : "past"} the old ${OLD_CUT.toLocaleString()} characters`);
  }

  const results: RunResult[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const c of cases) {
      for (const side of ["before", "after"] as const) {
        const res = { ...(await runCase(c, side, tools[side], model)), deep: c.deep };
        results.push(res);
        console.log(
          `${String(r + 1).padStart(2)} ${side.padEnd(6)} ${c.id.padEnd(22)} ${res.correct ? "RIGHT" : "wrong"}${res.grounded ? " (grounded)" : ""} calls=${res.calls.length} in=${res.inputTokens} ${res.ms}ms  ${res.answer.slice(0, 80).replace(/\n/g, " ")}`,
        );
      }
    }
  }

  const sum = (rs: RunResult[]) => ({
    runs: rs.length,
    right: rs.filter((x) => x.correct).length,
    grounded: rs.filter((x) => x.grounded).length,
    calls: rs.reduce((n, x) => n + x.calls.length, 0),
    resultChars: rs.reduce((n, x) => n + x.resultChars, 0),
    inputTokens: rs.reduce((n, x) => n + x.inputTokens, 0),
    outputTokens: rs.reduce((n, x) => n + x.outputTokens, 0),
    ms: rs.reduce((n, x) => n + x.ms, 0),
  });
  const table: Record<string, ReturnType<typeof sum>> = {};
  for (const side of ["before", "after"] as const) {
    for (const group of ["deep", "inside"] as const) {
      table[`${side} ${group}`] = sum(results.filter((x) => x.side === side && x.deep === (group === "deep")));
    }
    table[`${side} all`] = sum(results.filter((x) => x.side === side));
  }
  console.log("\nside group      runs right grounded calls  tokens-in tokens-out  seconds");
  for (const [k, v] of Object.entries(table)) {
    console.log(
      `${k.padEnd(16)} ${String(v.runs).padStart(4)} ${String(v.right).padStart(5)} ${String(v.grounded).padStart(8)} ${String(v.calls).padStart(5)} ${String(v.inputTokens).padStart(10)} ${String(v.outputTokens).padStart(10)} ${(v.ms / 1000).toFixed(1).padStart(8)}`,
    );
  }
  const file = path.join(outDir, `web-fetch-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" }).trim();
  const after = `${git("rev-parse", "HEAD")}${git("status", "--porcelain", "--", "src").length > 0 ? " + uncommitted src changes" : ""}`;
  const beforeSha = git("rev-parse", ref);
  console.log(`before = ${ref} (${beforeSha}), after = ${after}`);
  writeFileSync(
    file,
    JSON.stringify({ model, repeat, before: `${ref} ${beforeSha}`, after, cases, table, results }, null, 2),
  );
  console.log(`\nReport: ${file}`);
}

await main();
