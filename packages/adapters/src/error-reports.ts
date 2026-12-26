import type { Breadcrumb, StackFrame, StackLineParser } from "@sentry/core";
import { REPORT_OPTIONS } from "./error-scrub";

/**
 * A report's tags: pseudonymous internal ids (org_id, user_id, agent_id, run_id, machine_id), the route as a
 * pattern, the HTTP method and status, a job's kind and attempt. Empty values are left out.
 */
export type ErrorTags = Record<string, string | number | boolean | null | undefined>;

/**
 * What a report carries besides its error (ADR 0104 addendum of 2026-11-29): the trail of what the person was doing,
 * and React's render stack when a screen broke. Scrubbed as bare breadcrumbs are (`scrubBreadcrumb`), so the same
 * rules hold: a route's pattern, never words people wrote.
 */
export interface CaptureExtra {
  breadcrumbs?: Breadcrumb[];
  /** React's `componentStack`: `<TabScreen> in <Tabs>`, which names components, never people. */
  componentStack?: string;
}

/** Where the server's unexpected errors go besides its log (ADR 0104). */
export interface ErrorReporter {
  /** Reports `error`; `unhandled`: nothing caught it. Returns the report's id, or undefined when none is sent. */
  capture(error: unknown, tags?: ErrorTags, unhandled?: boolean, extra?: CaptureExtra): string | undefined;
  /** Waits up to `timeoutMs` for the reports still on their way, before the process exits. */
  flush(timeoutMs: number): Promise<boolean>;
}

export const noErrorReports: ErrorReporter = { capture: () => undefined, flush: async () => true };

export interface ErrorReportsOptions {
  /** A project's DSN on a Sentry-compatible server (`SENTRY_DSN`); absent: no reports. */
  dsn?: string;
  environment: string;
  release: string;
  /**
   * A build's own number under the release (`mobile@0.1.0` + `dist: "57"`): a phone app's Hermes source maps are
   * found by the pair, so two TestFlight builds of one version stay apart (ADR 0104 addendum of 2026-11-29).
   */
  dist?: string;
  fetch?: typeof fetch;
  /** What runs the reporting code: the server's Bun, the phone app's JavaScript engine. */
  platform?: string;
  runtime: { name: string; version?: string };
}

/** Reports wait at most this long for the server that takes them. */
const SEND_TIMEOUT_MS = 10_000;

/**
 * The time budget of one send, as a signal. `AbortSignal.timeout` is newer than some JavaScript engines a phone app
 * may run on (Hermes on an older iOS): where it is missing, the same deadline from a controller and a timer, which is
 * cleared as the send settles so a long-lived page never keeps one alive.
 */
export function sendSignal(timeoutMs: number): { signal: AbortSignal; done: () => void } {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(timeoutMs), done: () => undefined };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/**
 * Hermes' and V8's stack lines as Sentry's frames (ADR 0104 addendum of 2026-11-29). A release build of the phone app
 * runs on Hermes, whose frames name an address in the bundle, never a file:
 *
 *   at doWork (address at index.ios.bundle:1:23456)
 *   at fn (index.ios.bundle:1:234)
 *   fn@app:///index.ios.bundle:1:234
 *
 * Both are `filename` + `lineno` + `colno`, which is what source maps are found by; a URL's query (a bundle's
 * `?platform=ios&dev=true`) is dropped so every build's frames match the one map. This parser goes ahead of the SDK's
 * `nodeStackLineParser` (priority 90), whose own pattern reads the `address at …` prefix as the file's name.
 */
function isWsCode(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    c === 0xfeff ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function hasLineBreak(s: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

function stripQueryHash(file: string): string {
  const q = file.indexOf("?");
  const h = file.indexOf("#");
  if (q < 0) return h < 0 ? file : file.slice(0, h);
  if (h < 0) return file.slice(0, q);
  return file.slice(0, q < h ? q : h);
}

function parseLineCol(
  s: string,
  endInit: number,
  allowParen: boolean,
): { headEnd: number; lineno: number; colno: number } | null {
  let end = endInit;
  while (end > 0 && isWsCode(s.charCodeAt(end - 1))) end--;
  if (allowParen && end > 0 && s.charCodeAt(end - 1) === 41) end--;
  const colEnd = end;
  let colno = 0;
  let mult = 1;
  while (end > 0) {
    const d = s.charCodeAt(end - 1) - 48;
    if (d < 0 || d > 9) break;
    colno += d * mult;
    mult *= 10;
    end--;
  }
  if (end === colEnd || end === 0 || s.charCodeAt(end - 1) !== 58) return null;
  if (colEnd - end > 15) colno = Number(s.slice(end, colEnd));
  end--;
  const lineEnd = end;
  let lineno = 0;
  mult = 1;
  while (end > 0) {
    const d = s.charCodeAt(end - 1) - 48;
    if (d < 0 || d > 9) break;
    lineno += d * mult;
    mult *= 10;
    end--;
  }
  if (end === lineEnd || end === 0 || s.charCodeAt(end - 1) !== 58) return null;
  if (lineEnd - end > 15) lineno = Number(s.slice(end, lineEnd));
  return { headEnd: end - 1, lineno, colno };
}

export const hermesStackFrame = (line: string): StackFrame | undefined => {
  const n = line.length;
  let i = 0;
  while (i < n && isWsCode(line.charCodeAt(i))) i++;
  if (i + 2 < n && line.charCodeAt(i) === 97 && line.charCodeAt(i + 1) === 116 && isWsCode(line.charCodeAt(i + 2))) {
    let j = i + 3;
    while (j < n && isWsCode(line.charCodeAt(j))) j++;
    if (!hasLineBreak(line, j, n)) {
      const at = splitFrame(line, j, n);
      if (at) return at;
    }
  }
  // `name@file:line:col`, as Hermes and SpiderMonkey write it.
  const pos = parseLineCol(line, n, false);
  if (!pos || hasLineBreak(line, i, pos.headEnd)) return undefined;
  const at = line.indexOf("@", i);
  if (at < 0 || at + 1 >= pos.headEnd) return undefined;
  return frameOf(line.slice(i, at), line.slice(at + 1, pos.headEnd), pos.lineno, pos.colno);
};

/**
 * The part after `at `: `name (file:line:col)`, `name (address at file:line:col)`, `(address at file:line:col)` (no
 * name) or a bare `file:line:col`. The address prefix is cut first, so the file's own name never swallows it.
 */
function splitFrame(line: string, start: number, end: number): StackFrame | undefined {
  const pos = parseLineCol(line, end, true);
  if (!pos || pos.headEnd < start) return undefined;
  // `name (…`, or none: the parenthesis says whether there is a name.
  const paren = line.indexOf("(", start);
  let fn: string | undefined;
  let fileStart: number;
  if (paren >= 0 && paren < pos.headEnd) {
    let fnEnd = paren;
    while (fnEnd > start && isWsCode(line.charCodeAt(fnEnd - 1))) fnEnd--;
    fn = line.slice(start, fnEnd);
    fileStart = paren + 1;
  } else {
    fileStart = start;
  }
  if (
    line.startsWith("address at", fileStart) &&
    fileStart + 10 < pos.headEnd &&
    isWsCode(line.charCodeAt(fileStart + 10))
  ) {
    fileStart += 11;
    while (fileStart < pos.headEnd && isWsCode(line.charCodeAt(fileStart))) fileStart++;
  }
  if (fileStart >= pos.headEnd) return undefined;
  return frameOf(fn, line.slice(fileStart, pos.headEnd), pos.lineno, pos.colno);
}

/** The parser as the SDK takes one, with a priority under its own. */
export const hermesStackLineParser: StackLineParser = [10, hermesStackFrame];

function frameOf(fn: string | undefined, file: string, lineno: number, colno: number): StackFrame {
  const filename = stripQueryHash(file);
  let fnName: string | undefined;
  if (fn) {
    if (fn.length > 2 && fn.charCodeAt(0) === 97 && fn.charCodeAt(1) === 116 && isWsCode(fn.charCodeAt(2))) {
      let k = 3;
      while (k < fn.length && isWsCode(fn.charCodeAt(k))) k++;
      fnName = fn.slice(k);
    } else {
      fnName = fn;
    }
  }
  return {
    filename,
    ...(fnName !== undefined ? { function: fnName } : {}),
    ...(Number.isFinite(lineno) ? { lineno } : {}),
    ...(Number.isFinite(colno) ? { colno } : {}),
  };
}

/**
 * Error reports to a Sentry-compatible server, through the Sentry SDK: errors only, scrubbed (`scrubEvent`), each
 * deduplicated and held back while the server rate-limits. Without a DSN nothing is sent and the SDK is never loaded.
 */
export async function createErrorReporter(
  options: ErrorReportsOptions,
  load = () => import("@sentry/core"),
): Promise<ErrorReporter> {
  if (!options.dsn) return noErrorReports;
  const sentry = await load();
  const send = options.fetch ?? fetch;
  const client = new sentry.ServerRuntimeClient({
    ...REPORT_OPTIONS,
    dsn: options.dsn,
    environment: options.environment,
    release: options.release,
    ...(options.dist !== undefined ? { dist: options.dist } : {}),
    platform: options.platform ?? "node",
    runtime: options.runtime,
    _metadata: { sdk: { name: "sentry.javascript.core", version: sentry.SDK_VERSION } },
    integrations: [sentry.dedupeIntegration(), sentry.linkedErrorsIntegration()],
    // Hermes' frames first (the phone app), then the SDK's for Node and V8: only the first parser that reads a line
    // answers, and each declines what it doesn't know.
    stackParser: sentry.createStackParser(hermesStackLineParser, sentry.nodeStackLineParser()),
    transport: (transport) =>
      sentry.createTransport(transport, async ({ body }) => {
        const { signal, done } = sendSignal(SEND_TIMEOUT_MS);
        try {
          const res = await send(transport.url, {
            method: "POST",
            // A string, or bytes only for an attachment, which these reports never carry.
            body: body as string,
            headers: transport.headers,
            signal,
          });
          return {
            statusCode: res.status,
            headers: {
              "x-sentry-rate-limits": res.headers.get("x-sentry-rate-limits"),
              "retry-after": res.headers.get("retry-after"),
            },
          };
        } finally {
          done();
        }
      }),
  });
  client.init();
  return {
    capture(error, tags = {}, unhandled = false, extra) {
      const scope = new sentry.Scope();
      scope.setClient(client);
      for (const [name, value] of Object.entries(tags)) {
        if (value !== undefined && value !== null && value !== "") scope.setTag(name, String(value));
      }
      if (extra?.componentStack) scope.setContext("react", { componentStack: extra.componentStack });
      // Added through the client's `beforeBreadcrumb` as they go (which the scope's own already has from
      // `REPORT_OPTIONS`), so whatever a caller hands over is scrubbed like the rest.
      for (const crumb of extra?.breadcrumbs ?? []) scope.addBreadcrumb(crumb);
      return scope.captureException(error, { data: { mechanism: { type: "generic", handled: !unhandled } } });
    },
    flush: async (timeoutMs) => client.flush(timeoutMs),
  };
}

/** For tests: keeps what was reported. */
export function createFakeErrorReporter() {
  const reports: { error: unknown; tags: ErrorTags; unhandled: boolean; extra?: CaptureExtra }[] = [];
  const reporter: ErrorReporter = {
    capture(error, tags = {}, unhandled = false, extra) {
      reports.push({ error, tags, unhandled, ...(extra ? { extra } : {}) });
      return `report-${reports.length}`;
    },
    flush: async () => true,
  };
  return { ...reporter, reports };
}
