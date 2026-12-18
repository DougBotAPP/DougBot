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
const SECRET_PATHS: [RegExp, string][] = [
  [/^\/api\/hooks\/[^/]+/, "/api/hooks/…"],
  [/^\/api\/webhooks\/(whatsapp|whatsapp-meta)\/[^/]+/, "/api/webhooks/$1/…"],
  [/^\/api\/webhooks\/(phone-call|phone-verify)\/([^/]+)\/[^/]+/, "/api/webhooks/$1/$2/…"],
  [/^\/api\/wallet-relay\/v1\/(phone-hooks|phone-verify-hooks)\/([^/]+)\/[^/]+/, "/api/wallet-relay/v1/$1/$2/…"],
  [/^\/api\/(connector-media|feedback-files)\/[^/]+/, "/api/$1/…"],
  [/^\/api\/home-widgets\/v1\/[^/]+/, "/api/home-widgets/v1/…"],
  [/^\/api\/app\/(invitations|push\/devices)\/[^/]+/, "/api/app/$1/…"],
  [/^\/api\/machines\/connect-links\/[^/]+/, "/api/machines/connect-links/…"],
  [/^\/(p|f)\/api\/[^/]+/, "/$1/api/…"],
  [/^\/(p|f|i|invite)\/(?!api\/)[^/]+/, "/$1/…"],
];

/** A request's path as a log line keeps it, its credential left out. */
export const loggedPath = (path: string) =>
  SECRET_PATHS.reduce((out, [pattern, masked]) => out.replace(pattern, masked), path);
