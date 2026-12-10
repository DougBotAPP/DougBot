import { afterEach, describe, expect, test } from "bun:test";
import { diagnostics, exitReason, formatLifecycleSummary, resetLocalServer } from "../../electron/main/local-server";

afterEach(resetLocalServer);

describe("local server diagnostics lifecycle summary", () => {
  test("formatLifecycleSummary formats clean state, exit code, signal, timestamp, and restart count without secrets", () => {
    expect(formatLifecycleSummary("running", null, 0)).toBe("lifecycle: state=running, last_exit=none, restarts=0");

    expect(
      formatLifecycleSummary(
        "restarting",
        { code: 1, signal: null, reason: "restarted", at: "2026-12-09T13:44:52.000Z" },
        2,
      ),
    ).toBe("lifecycle: state=restarting, last_exit=code 1 (restarted) at 2026-12-09T13:44:52.000Z, restarts=2");

    expect(
      formatLifecycleSummary(
        "failing",
        { code: null, signal: "SIGKILL", reason: "timed_out", at: "2026-12-09T13:45:00.000Z" },
        3,
      ),
    ).toBe("lifecycle: state=failing, last_exit=signal SIGKILL (timed_out) at 2026-12-09T13:45:00.000Z, restarts=3");
  });

  test("exitReason classifies intentional stops, timeouts, known exit codes, and supervisor outcomes", () => {
    expect(exitReason(true, false, 0, { kind: "nothing" })).toBe("stopped");
    expect(exitReason(false, true, null, { kind: "giveUp" })).toBe("timed_out");
    expect(exitReason(false, false, 5, { kind: "newPort" })).toBe("port_taken");
    expect(exitReason(false, false, 3, { kind: "restart", delayMs: 1000 })).toBe("locked");
    expect(exitReason(false, false, 1, { kind: "restart", delayMs: 1000 })).toBe("restarted");
    expect(exitReason(false, false, 1, { kind: "goBack", to: "0.8.30" })).toBe("rolled_back");
    expect(exitReason(false, false, 1, { kind: "giveUp" })).toBe("failed");
  });

  test("diagnostics() includes the lifecycle summary line right after the server here header", () => {
    const out = diagnostics();
    const lines = out.split("\n");
    expect(lines[1]).toMatch(/^server here: /);
    expect(lines[2]).toMatch(/^lifecycle: state=\w+, last_exit=none, restarts=0$/);
  });
});
