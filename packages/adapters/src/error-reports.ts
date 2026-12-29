import type { Breadcrumb, Event, Exception, StackFrame, StackLineParser } from "@sentry/core";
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

/** Parsed components of a Sentry DSN (`https://<publicKey>[:<secret>]@<host>[:<port>][<path>]/<projectId>`). */
export interface ParsedSentryDsn {
  dsn: string;
  envelopeUrl: string;
  publicKey: string;
  secretKey?: string;
  projectId: string;
}

/** Reports wait at most this long for the server that takes them. */
const SEND_TIMEOUT_MS = 10_000;
/** Maximum frames kept per exception stacktrace (Sentry's own cap). */
const MAX_STACK_FRAMES = 50;
/** Maximum `error.cause` chain depth walked when building linked exceptions. */
const MAX_CAUSE_DEPTH = 5;
/** Maximum concurrent outbound envelopes tracked so an error storm stays bounded in memory. */
const MAX_IN_FLIGHT = 30;
const SDK_INFO = { name: "dougbot.error-reporter", version: "1.0.0" };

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
 * Parses a Sentry DSN into its Envelope v7 endpoint URL and auth key, supporting standard DSNs and deployments
 * hosted under a path prefix. Returns `null` when the DSN is malformed or uses a non-HTTP(S) protocol.
 */
export function parseSentryDsn(raw: string): ParsedSentryDsn | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const publicKey = decodeURIComponent(url.username);
  if (!publicKey || !url.host) return null;
  const segments = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  const projectId = segments.pop();
  if (!projectId || !/^\d+$/.test(projectId)) return null;
  const prefix = segments.length > 0 ? `/${segments.join("/")}` : "";
  const secretKey = url.password ? decodeURIComponent(url.password) : undefined;
  return {
    dsn: trimmed,
    envelopeUrl: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
    publicKey,
    ...(secretKey ? { secretKey } : {}),
    projectId,
  };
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
 * `?platform=ios&dev=true`) is dropped so every build's frames match the one map.
 */
export const hermesStackFrame = (line: string): StackFrame | undefined => {
  const rest = /^\s*at\s+(.*)$/.exec(line)?.[1];
  if (rest !== undefined) {
    const at = splitFrame(rest);
    if (at) return at;
  }
  // `name@file:line:col`, as Hermes and SpiderMonkey write it.
  const flat = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/.exec(line);
  return flat ? frameOf(flat[1], flat[2] ?? line, flat[3], flat[4]) : undefined;
};

/**
 * The part after `at `: `name (file:line:col)`, `name (address at file:line:col)`, `(address at file:line:col)` (no
 * name) or a bare `file:line:col`. The address prefix is cut first, so the file's own name never swallows it.
 */
function splitFrame(rest: string): StackFrame | undefined {
  const position = /:(\d+):(\d+)\)?\s*$/.exec(rest);
  if (!position) return undefined;
  const head = rest.slice(0, position.index);
  // `name (…`, or none: the parenthesis says whether there is a name.
  const named = /^(.*?)\s*\((.*)$/.exec(head);
  const fn = named ? named[1] : undefined;
  const file = (named?.[2] ?? head).replace(/^address at\s+/, "");
  if (!file) return undefined;
  return frameOf(fn, file, position[1] ?? "0", position[2] ?? "0");
}

/** The parser as a prioritized tuple, ordered ahead of Node's default stack parser (priority 90). */
export const hermesStackLineParser: StackLineParser = [10, hermesStackFrame];

function frameOf(fn: string | undefined, file: string, line: string | undefined, col: string | undefined): StackFrame {
  const filename = file.replace(/[?#].*$/, "");
  const lineno = line === undefined ? undefined : Number(line);
  const colno = col === undefined ? undefined : Number(col);
  return {
    filename,
    ...(fn ? { function: fn.replace(/^at\s+/, "") } : {}),
    ...(lineno !== undefined && Number.isFinite(lineno) ? { lineno } : {}),
    ...(colno !== undefined && Number.isFinite(colno) ? { colno } : {}),
  };
}

/** Parses a JavaScript/Hermes/V8/JSC stack string into Sentry frames (outermost frame first, crash site last). */
export function parseStackFrames(stack: string): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const line of stack.split("\n")) {
    if (frames.length >= MAX_STACK_FRAMES) break;
    const frame = hermesStackFrame(line);
    if (frame) frames.push(frame);
  }
  return frames.reverse();
}

function randomEventId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  return hex;
}

function errorLike(value: unknown): value is { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown } {
  return (
    value instanceof Error || (typeof value === "object" && value !== null && ("message" in value || "stack" in value))
  );
}

function safeValueString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function exceptionFromUnknown(error: unknown, handled: boolean, mechanismType: "generic" | "chained"): Exception {
  if (errorLike(error)) {
    const type = typeof error.name === "string" && error.name ? error.name : "Error";
    const value = typeof error.message === "string" && error.message ? error.message : String(error);
    const frames = typeof error.stack === "string" ? parseStackFrames(error.stack) : [];
    return {
      type,
      value,
      mechanism: { type: mechanismType, handled },
      ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
    };
  }
  return {
    type: "Error",
    value: safeValueString(error),
    mechanism: { type: mechanismType, handled },
  };
}

/**
 * Walks `error.cause` up to `MAX_CAUSE_DEPTH` levels (guarding against cycles) and returns exceptions oldest/root
 * cause first and outermost error last, matching Sentry's linked-errors convention.
 */
function exceptionValuesFromError(error: unknown, unhandled: boolean): Exception[] {
  const handled = !unhandled;
  const chain: Exception[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;
  while (current !== undefined && current !== null && depth <= MAX_CAUSE_DEPTH) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);
    }
    chain.push(exceptionFromUnknown(current, handled, depth === 0 ? "generic" : "chained"));
    if (!errorLike(current) || current.cause === undefined || current.cause === null) break;
    current = current.cause;
    depth++;
  }
  if (chain.length === 0) chain.push(exceptionFromUnknown(error, handled, "generic"));
  return chain.reverse();
}

function isSameStacktrace(a: StackFrame[] | undefined, b: StackFrame[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const fa = a[i];
    const fb = b[i];
    if (
      fa?.filename !== fb?.filename ||
      fa?.lineno !== fb?.lineno ||
      fa?.colno !== fb?.colno ||
      fa?.function !== fb?.function
    ) {
      return false;
    }
  }
  return true;
}

/** Drops immediate back-to-back duplicate exceptions (same type, value, and stacktrace). */
function isDuplicateEvent(current: Event, previous: Event | undefined): boolean {
  if (!previous) return false;
  const cur = current.exception?.values?.[0];
  const prev = previous.exception?.values?.[0];
  if (!cur || !prev) return false;
  if (cur.type !== prev.type || cur.value !== prev.value) return false;
  return isSameStacktrace(cur.stacktrace?.frames, prev.stacktrace?.frames);
}

/** Parses Sentry's `x-sentry-rate-limits` or HTTP `retry-after` headers into a backoff duration in ms. */
function parseRateLimitMs(headers: Headers, status: number): number {
  const limits = headers.get("x-sentry-rate-limits");
  if (limits) {
    let maxSeconds = 0;
    for (const part of limits.split(",")) {
      const [rawSeconds, rawCategories] = part.trim().split(":");
      const seconds = Number(rawSeconds);
      if (!Number.isFinite(seconds) || seconds <= 0) continue;
      const categories = (rawCategories ?? "").split(";").filter(Boolean);
      if (categories.length === 0 || categories.includes("error")) {
        if (seconds > maxSeconds) maxSeconds = seconds;
      }
    }
    if (maxSeconds > 0) return maxSeconds * 1000;
  }
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
    const target = Date.parse(retryAfter);
    if (Number.isFinite(target)) return Math.max(0, target - Date.now());
  }
  return status === 429 ? 60_000 : 0;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).byteLength;
  return text.length;
}

function buildAuthHeader(dsn: ParsedSentryDsn): string {
  const parts = [
    "sentry_version=7",
    `sentry_client=${SDK_INFO.name}/${SDK_INFO.version}`,
    `sentry_key=${dsn.publicKey}`,
  ];
  if (dsn.secretKey) parts.push(`sentry_secret=${dsn.secretKey}`);
  return `Sentry ${parts.join(", ")}`;
}

function buildEnvelope(dsn: ParsedSentryDsn, event: Event, eventId: string): string {
  const header = JSON.stringify({
    event_id: eventId,
    sent_at: new Date().toISOString(),
    dsn: dsn.dsn,
    sdk: SDK_INFO,
  });
  const payload = JSON.stringify(event);
  const itemHeader = JSON.stringify({
    type: "event",
    length: utf8ByteLength(payload),
  });
  return `${header}\n${itemHeader}\n${payload}`;
}

/**
 * Error reports to a Sentry-compatible server over the Sentry Envelope v7 HTTP protocol: errors only, scrubbed
 * (`scrubEvent`), deduplicated, and held back while the server rate-limits. Zero runtime SDK dependencies;
 * without a valid DSN nothing is sent.
 */
export async function createErrorReporter(options: ErrorReportsOptions): Promise<ErrorReporter> {
  if (!options.dsn) return noErrorReports;
  const parsed = parseSentryDsn(options.dsn);
  if (!parsed) return noErrorReports;

  const send = options.fetch ?? fetch;
  const authHeader = buildAuthHeader(parsed);
  const inFlight = new Set<Promise<void>>();
  let previousEvent: Event | undefined;
  let rateLimitedUntil = 0;

  return {
    capture(error, tags = {}, unhandled = false, extra) {
      if (Date.now() < rateLimitedUntil || inFlight.size >= MAX_IN_FLIGHT) return undefined;
      const eventId = randomEventId();
      const nowSec = Date.now() / 1000;

      const cleanTags: Record<string, string> = {};
      for (const [name, value] of Object.entries(tags)) {
        if (value !== undefined && value !== null && value !== "") cleanTags[name] = String(value);
      }

      const breadcrumbs: Breadcrumb[] = [];
      for (const crumb of extra?.breadcrumbs ?? []) {
        breadcrumbs.push({ timestamp: nowSec, ...crumb });
      }

      const contexts: Record<string, Record<string, unknown>> = {
        runtime: { ...options.runtime },
      };
      if (extra?.componentStack) contexts.react = { componentStack: extra.componentStack };

      const rawEvent: Event = {
        event_id: eventId,
        timestamp: nowSec,
        level: "error",
        platform: options.platform ?? "node",
        environment: options.environment,
        release: options.release,
        ...(options.dist !== undefined ? { dist: options.dist } : {}),
        sdk: SDK_INFO,
        contexts,
        ...(Object.keys(cleanTags).length > 0 ? { tags: cleanTags } : {}),
        ...(breadcrumbs.length > 0 ? { breadcrumbs } : {}),
        exception: { values: exceptionValuesFromError(error, unhandled) },
      };

      const scrubbed = REPORT_OPTIONS.beforeSend(rawEvent);
      if (!scrubbed || isDuplicateEvent(scrubbed, previousEvent)) return undefined;
      previousEvent = scrubbed;

      const body = buildEnvelope(parsed, scrubbed, eventId);
      const task = (async () => {
        const { signal, done } = sendSignal(SEND_TIMEOUT_MS);
        try {
          const res = await send(parsed.envelopeUrl, {
            method: "POST",
            body,
            headers: {
              "Content-Type": "application/x-sentry-envelope",
              "X-Sentry-Auth": authHeader,
            },
            signal,
          });
          const backoffMs = parseRateLimitMs(res.headers, res.status);
          if (backoffMs > 0) rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + backoffMs);
        } catch {
          // Reporting failures must never crash or create unhandled rejections in the host app.
        } finally {
          done();
        }
      })();
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
      return eventId;
    },

    async flush(timeoutMs: number): Promise<boolean> {
      if (inFlight.size === 0) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const done = Promise.allSettled([...inFlight]).then(() => true);
        const timeout = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        });
        return await Promise.race([done, timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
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
