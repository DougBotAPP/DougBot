import type { CraftFinding } from "./social-check";

/**
 * Deterministic Engineering Delivery QA Gate (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 * catches leaked credentials, dangerous security anti-patterns, leftover debug logs, unverified claims (delivering
 * code without passing build/test commands), and missing plain-language explanations before Junin reports "pronto".
 */

export interface EngineeringVerificationCmd {
  command: string;
  exit_code: number;
  summary?: string;
}

export interface EngineeringCheckInput {
  diff_or_code?: string;
  changed_files?: string[];
  checks_run?: EngineeringVerificationCmd[];
  plain_summary?: string;
  docs_only?: boolean;
}

export interface EngineeringCheckResult {
  pass: boolean;
  score: number;
  metrics: {
    addedLines: number;
    checksPassed: number;
    checksFailed: number;
    changedFiles: number;
  };
  fixes: CraftFinding[];
  looks: CraftFinding[];
}

const SECRET_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "OpenAI/Stripe-style secret key", re: /\b(?:sk|rk)_(?:live|test|proj)_[A-Za-z0-9_-]{16,}\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  {
    name: "hardcoded password/secret literal",
    re: /\b(?:password|api_?secret|jwt_?secret)\s*[:=]\s*["'][^"'\s]{10,}["']/i,
  },
];

const SECURITY_ANTIPATTERNS: readonly { code: string; message: string; re: RegExp }[] = [
  {
    code: "eval_usage",
    message: "Added dynamic eval()/new Function() call — high code-injection risk.",
    re: /\b(?:eval\s*\(|new\s+Function\s*\()/,
  },
  {
    code: "tls_disabled",
    message: "TLS verification disabled (rejectUnauthorized: false / NODE_TLS_REJECT_UNAUTHORIZED=0).",
    re: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0/,
  },
  {
    code: "sql_string_interpolation",
    message: "Potential SQL injection: raw string interpolation inside a SQL query template.",
    re: /`[^`]*(?:\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b)[^`]*\$\{[^}]+\}[^`]*`/i,
  },
  {
    code: "dangerous_inner_html",
    message: "Added dangerouslySetInnerHTML/innerHTML assignment — verify strict sanitization.",
    re: /\bdangerouslySetInnerHTML\b|\.innerHTML\s*=/,
  },
];

function extractAddedLines(diffOrCode: string): string[] {
  const lines = diffOrCode.split(/\r?\n/);
  const looksLikeUnifiedDiff = lines.some((l) => l.startsWith("+++ ") || l.startsWith("@@ "));
  if (!looksLikeUnifiedDiff) return lines;
  return lines.filter((l) => l.startsWith("+") && !l.startsWith("+++ ")).map((l) => l.slice(1));
}

export function checkEngineeringDelivery(input: EngineeringCheckInput): EngineeringCheckResult {
  const fixes: CraftFinding[] = [];
  const looks: CraftFinding[] = [];
  const added = input.diff_or_code ? extractAddedLines(input.diff_or_code) : [];
  const addedText = added.join("\n");
  const checks = Array.isArray(input.checks_run) ? input.checks_run : [];
  const changedFiles = Array.isArray(input.changed_files) ? input.changed_files : [];

  // 1. Secret leak scan
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(addedText)) {
      fixes.push({
        level: "fix",
        code: "secret_in_code",
        message: `Possible ${p.name} detected in added code/diff. Move secrets to environment variables or Vault immediately.`,
      });
    }
  }

  // 2. Security anti-patterns
  for (const anti of SECURITY_ANTIPATTERNS) {
    if (anti.re.test(addedText)) {
      const level = anti.code === "dangerous_inner_html" ? "look" : "fix";
      (level === "fix" ? fixes : looks).push({ level, code: anti.code, message: anti.message });
    }
  }

  // 3. Debug leftovers & TODOs
  const debugLines = added.filter((l) => /\bconsole\.(?:log|debug)\s*\(|\bdebugger\b/.test(l)).length;
  if (debugLines > 0) {
    looks.push({
      level: "look",
      code: "debug_leftovers",
      message: `${debugLines} added debug statement(s) (console.log/debugger). Remove before merging unless intentional logging.`,
    });
  }
  const todoLines = added.filter((l) => /\b(?:TODO|FIXME|XXX|HACK)\b/.test(l)).length;
  if (todoLines > 0) {
    looks.push({
      level: "look",
      code: "unfinished_todos",
      message: `${todoLines} added TODO/FIXME/HACK marker(s) in the diff.`,
    });
  }

  // 4. Verification command evidence
  const passed = checks.filter((c) => c.exit_code === 0).length;
  const failed = checks.filter((c) => c.exit_code !== 0);
  for (const f of failed) {
    fixes.push({
      level: "fix",
      code: "verification_failed",
      message: `Verification command failed (exit ${f.exit_code}): ${f.command}. Fix before delivering.`,
    });
  }
  const isCodeChange =
    !input.docs_only && (added.length > 0 || changedFiles.some((f) => !/\.(?:md|txt|mdx)$/i.test(f)));
  if (isCodeChange && passed === 0) {
    fixes.push({
      level: "fix",
      code: "no_verification_evidence",
      message: "No passing build, typecheck, lint, or test command was recorded for this code change.",
    });
  }

  // 5. Plain-language stakeholder summary
  const summary = (input.plain_summary ?? "").trim();
  if (!summary) {
    looks.push({
      level: "look",
      code: "missing_plain_summary",
      message: "Include a short plain-language summary of what changed for non-technical team members.",
    });
  } else if (/at\s+\S+\s+\([^)]+:\d+:\d+\)|TypeError:|SyntaxError:/.test(summary)) {
    looks.push({
      level: "look",
      code: "jargon_in_summary",
      message: "plain_summary contains raw stack trace/error syntax; rewrite for a non-technical reader.",
    });
  }

  const score = Math.max(0, 100 - fixes.length * 25 - looks.length * 8);
  return {
    pass: fixes.length === 0,
    score,
    metrics: {
      addedLines: added.length,
      checksPassed: passed,
      checksFailed: failed.length,
      changedFiles: changedFiles.length,
    },
    fixes,
    looks,
  };
}
