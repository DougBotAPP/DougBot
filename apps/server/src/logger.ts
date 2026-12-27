// The subpath, not the package: the freeze watch's thread loads this file and nothing else of the adapters.
import { type ErrorReporter, type ErrorTags, noErrorReports } from "@dougbot/adapters/error-reports";

type Level = "debug" | "info" | "warn" | "error";

/** How a log line is written: `json` by default, `gcp` for Google Cloud Logging. */
export type LogFormat = "json" | "gcp";

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** The names Google Cloud Logging gives its severities. */
const GCP_SEVERITY: Record<Level, string> = { debug: "DEBUG", info: "INFO", warn: "WARNING", error: "ERROR" };

/** Log fields a reported error takes as tags (internal ids and what was running), under these names. */
const TAG_FIELDS: Record<string, string> = {
  orgId: "org_id",
  userId: "user_id",
  agentId: "agent_id",
  runId: "run_id",
  machineId: "machine_id",
  requestId: "request_id",
  route: "route",
  method: "method",
  status: "status",
  job: "job",
  kind: "job_kind",
  jobId: "job_id",
  attempt: "job_attempt",
  outcome: "job_outcome",
  socket: "socket",
  handler: "handler",
  type: "event_type",
  tool: "tool",
};

/**
 * Minimal structured logger: one JSON object per line on stdout, which every
 * log collector understands without configuration. `format` `gcp` names the
 * level `severity` and the text `message` (`WARNING` for `warn`), the two
 * fields Google Cloud Logging reads, and puts the stack of a thrown `Error` in
 * `stack_trace`, the field its Error Reporting reads; they come after the log's
 * own fields, so none of those can replace them. `json` keeps `level` and `msg`.
 * An error line that carries what was thrown (`error`) is also reported to `errors`
 * (ADR 0104), tagged with its `TAG_FIELDS`; `unhandled: true` says nothing
 * caught it.
 */
export function createLogger(minLevel: Level, errors: ErrorReporter = noErrorReports, format: LogFormat = "json") {
  const log = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (order[level] >= order[minLevel]) {
      const thrown = fields && "error" in fields ? { error: String(fields.error) } : {};
      const time = new Date().toISOString();
      const stack = fields?.error instanceof Error ? fields.error.stack : undefined;
      const line = JSON.stringify(
        format === "gcp"
          ? {
              time,
              ...fields,
              ...thrown,
              severity: GCP_SEVERITY[level],
              message: msg,
              ...(typeof stack === "string" ? { stack_trace: stack } : {}),
            }
          : { time, level, msg, ...fields, ...thrown },
      );
      (level === "error" ? console.error : console.log)(line);
    }
    if (level !== "error" || !fields || !("error" in fields)) return;
    const tags: ErrorTags = { log: msg };
    for (const [field, tag] of Object.entries(TAG_FIELDS)) {
      const value = fields[field];
      if (typeof value === "string" || typeof value === "number") tags[tag] = value;
    }
    try {
      errors.capture(fields.error, tags, fields.unhandled === true);
    } catch {
      // A report that can't be made never fails what logged it: the line above holds the error.
    }
  };
  return {
    debug: (msg: string, fields?: Record<string, unknown>) => log("debug", msg, fields),
    info: (msg: string, fields?: Record<string, unknown>) => log("info", msg, fields),
    warn: (msg: string, fields?: Record<string, unknown>) => log("warn", msg, fields),
    error: (msg: string, fields?: Record<string, unknown>) => log("error", msg, fields),
    /** Waits up to `timeoutMs` for the reports still on their way: before the process exits. */
    flush: (timeoutMs: number) => errors.flush(timeoutMs),
  };
}

export type Logger = ReturnType<typeof createLogger>;

/**
 * Addresses whose own path is the credential: webhooks and callbacks (a routine's, a WhatsApp number's, a phone
 * call's), links opened with no account (an invitation's, a client's page, a scroll test's, a file's) and a device's
 * own (a widget's, a push token, a pairing code). A log line keeps none of them: whoever reads the logs could otherwise
 * act as that number, client or device. A new route of the kind joins this list.
 */
const RE_HOOKS = /^\/api\/hooks\/[^/]+/;
const RE_WHATSAPP = /^\/api\/webhooks\/(whatsapp|whatsapp-meta)\/[^/]+/;
const RE_PHONE = /^\/api\/webhooks\/(phone-call|phone-verify)\/([^/]+)\/[^/]+/;
const RE_WALLET_PHONE = /^\/api\/wallet-relay\/v1\/(phone-hooks|phone-verify-hooks)\/([^/]+)\/[^/]+/;
const RE_MEDIA = /^\/api\/(connector-media|feedback-files)\/[^/]+/;
const RE_HOME_WIDGETS = /^\/api\/home-widgets\/v1\/[^/]+/;
const RE_APP_SECRET = /^\/api\/app\/(invitations|push\/devices)\/[^/]+/;
const RE_MACHINE_LINK = /^\/api\/machines\/connect-links\/[^/]+/;
const RE_PF_API = /^\/(p|f)\/api\/[^/]+/;
const RE_PF_SHORT = /^\/(p|f|i|invite)\/(?!api\/)[^/]+/;

/** A request's path as a log line keeps it, its credential left out. */
export function loggedPath(path: string): string {
  if (path.length < 3 || path.charCodeAt(0) !== 47 /* '/' */) return path;
  const c1 = path.charCodeAt(1);
  if (c1 === 97 /* 'a' */) {
    if (!path.startsWith("/api/")) return path;
    const c5 = path.charCodeAt(5);
    if (c5 === 97 /* 'a' */) {
      if (path.startsWith("/api/app/invitations/") || path.startsWith("/api/app/push/devices/")) {
        return path.replace(RE_APP_SECRET, "/api/app/$1/…");
      }
      return path;
    }
    if (c5 === 104 /* 'h' */) {
      if (path.startsWith("/api/hooks/")) return path.replace(RE_HOOKS, "/api/hooks/…");
      if (path.startsWith("/api/home-widgets/v1/")) return path.replace(RE_HOME_WIDGETS, "/api/home-widgets/v1/…");
      return path;
    }
    if (c5 === 119 /* 'w' */) {
      if (path.startsWith("/api/webhooks/")) {
        if (path.startsWith("/api/webhooks/whatsapp")) return path.replace(RE_WHATSAPP, "/api/webhooks/$1/…");
        if (path.startsWith("/api/webhooks/phone-")) return path.replace(RE_PHONE, "/api/webhooks/$1/$2/…");
        return path;
      }
      if (path.startsWith("/api/wallet-relay/v1/phone-")) {
        return path.replace(RE_WALLET_PHONE, "/api/wallet-relay/v1/$1/$2/…");
      }
      return path;
    }
    if (c5 === 99 /* 'c' */ || c5 === 102 /* 'f' */) {
      if (path.startsWith("/api/connector-media/") || path.startsWith("/api/feedback-files/")) {
        return path.replace(RE_MEDIA, "/api/$1/…");
      }
      return path;
    }
    if (c5 === 109 /* 'm' */ && path.startsWith("/api/machines/connect-links/")) {
      return path.replace(RE_MACHINE_LINK, "/api/machines/connect-links/…");
    }
    return path;
  }
  if (c1 === 112 /* 'p' */ || c1 === 102 /* 'f' */) {
    if (path.charCodeAt(2) !== 47) return path;
    if (path.startsWith("api/", 3)) return path.replace(RE_PF_API, "/$1/api/…");
    return path.replace(RE_PF_SHORT, "/$1/…");
  }
  if (c1 === 105 /* 'i' */) {
    if (path.charCodeAt(2) === 47 || path.startsWith("/invite/")) return path.replace(RE_PF_SHORT, "/$1/…");
  }
  return path;
}
