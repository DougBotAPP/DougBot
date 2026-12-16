import { describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION, parseBrainEvent, SESSION_COMPACTION_PROTOCOL } from "../src/machine-protocol";

describe("machine-protocol session compaction (doug-0093)", () => {
  test("protocol version covers SESSION_COMPACTION_PROTOCOL", () => {
    expect(MACHINE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(SESSION_COMPACTION_PROTOCOL);
    expect(SESSION_COMPACTION_PROTOCOL).toBe(73);
  });

  test("parseBrainEvent keeps lastContextTokens and contextWindow on usage when positive", () => {
    expect(
      parseBrainEvent({
        type: "usage",
        input: 50_000,
        output: 1_200,
        source: "plan",
        lastContextTokens: 42_000,
        contextWindow: 200_000,
      }),
    ).toEqual({
      type: "usage",
      input: 50_000,
      output: 1_200,
      source: "plan",
      lastContextTokens: 42_000,
      contextWindow: 200_000,
    });
    // Missing or zero values are omitted rather than coerced into false telemetry.
    const without = parseBrainEvent({
      type: "usage",
      input: 100,
      output: 10,
      source: "plan",
      lastContextTokens: 0,
      contextWindow: -1,
    });
    expect(without).toEqual({ type: "usage", input: 100, output: 10, source: "plan" });
  });

  test("parseBrainEvent validates provider_retry payloads and rejects malformed ones", () => {
    expect(parseBrainEvent({ type: "provider_retry", attempt: 3, delayMs: 2500, error: "overloaded" })).toEqual({
      type: "provider_retry",
      attempt: 3,
      delayMs: 2500,
      error: "overloaded",
    });
    expect(parseBrainEvent({ type: "provider_retry", attempt: 1 })).toEqual({ type: "provider_retry", attempt: 1 });
    expect(parseBrainEvent({ type: "provider_retry", attempt: 0 })).toBeNull();
    expect(parseBrainEvent({ type: "provider_retry", attempt: -2 })).toBeNull();
    expect(parseBrainEvent({ type: "provider_retry" })).toBeNull();
    const longErr = parseBrainEvent({ type: "provider_retry", attempt: 2, error: "x".repeat(500) });
    expect(longErr?.type === "provider_retry" && longErr.error?.length).toBe(200);
  });

  test("parseBrainEvent validates compaction payloads and rejects malformed statuses", () => {
    expect(
      parseBrainEvent({
        type: "compaction",
        status: "completed",
        trigger: "requested",
        usedTokens: 64_000,
        contextWindow: 200_000,
      }),
    ).toEqual({
      type: "compaction",
      status: "completed",
      trigger: "requested",
      usedTokens: 64_000,
      contextWindow: 200_000,
    });
    expect(
      parseBrainEvent({ type: "compaction", status: "timed_out", trigger: "requested", reason: "deadline" }),
    ).toEqual({
      type: "compaction",
      status: "timed_out",
      trigger: "requested",
      reason: "deadline",
    });
    expect(parseBrainEvent({ type: "compaction", status: "unsupported", trigger: "requested" })).toEqual({
      type: "compaction",
      status: "unsupported",
      trigger: "requested",
    });
    // Invalid status is rejected; unknown trigger is dropped cleanly.
    expect(parseBrainEvent({ type: "compaction", status: "bogus" })).toBeNull();
    expect(parseBrainEvent({ type: "compaction", status: "started", trigger: "unknown" })).toEqual({
      type: "compaction",
      status: "started",
    });
  });
});

test("the tray's per-agent Stop on Computer Use is its own, additive protocol step", async () => {
  const p = await import("../src/machine-protocol");
  expect(p.COMPUTER_USE_STOP_PROTOCOL).toBeGreaterThan(p.BRAIN_PREWARM_PROTOCOL);
  expect(p.MACHINE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(p.COMPUTER_USE_STOP_PROTOCOL);
  // Older runners are still served: the step adds ops, it never raises the floor.
  expect(p.MIN_RUNNER_PROTOCOL).toBeLessThan(p.COMPUTER_USE_STOP_PROTOCOL);
  expect(p.COMPUTER_USE_STOPPED).toContain("Don't try again");
});

test("a computer says which coding CLIs it installs from the apps: by its runner, its system and its mode", async () => {
  const {
    CLI_INSTALL_ALL_PROTOCOL: all,
    CLI_INSTALL_PROTOCOL: first,
    cliInstallsOn,
  } = await import("../src/machine-protocol");
  const on = (protocol: number, os = "linux", system = false) => cliInstallsOn({ protocol, os, system });
  expect(on(first - 1)).toEqual([]);
  expect(on(all - 1)).toEqual(["claude", "codex"]);
  expect(on(all)).toEqual(["claude", "codex", "opencode", "antigravity"]);
  expect(on(all - 1, "linux", true)).toEqual([]);
  expect(on(all, "linux", true)).toEqual(["claude", "codex", "opencode", "antigravity"]);
  expect(on(all, "windows")).toEqual(["claude"]);
});
