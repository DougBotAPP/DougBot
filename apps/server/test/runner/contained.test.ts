import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeAgySettings } from "../../runner/agy-home";
import { antigravityTurnArgs } from "../../runner/brain-antigravity";
import { agyAcpAllows } from "../../runner/brain-antigravity-acp";
import { codexSandbox } from "../../runner/brain-codex";
import { codexThreadPolicy } from "../../runner/brain-codex-app";
import { RUNNER_CONTAINED_ENV, runnerContained } from "../../runner/contained";

// docs/adr/doug-0080-contained-runner.md: only a runner its launcher boxed lifts the CLIs' sandboxes, and only for work.
const was = process.env[RUNNER_CONTAINED_ENV];
afterEach(() => {
  if (was === undefined) delete process.env[RUNNER_CONTAINED_ENV];
  else process.env[RUNNER_CONTAINED_ENV] = was;
});

const bypass = { name: "run_command", args: { CommandLine: "python3 x.py", BypassSandbox: true } };

test("outside a box every CLI keeps its sandbox", () => {
  delete process.env[RUNNER_CONTAINED_ENV];
  expect(runnerContained()).toBe(false);
  expect(antigravityTurnArgs({ prompt: "oi" })).toContain("--sandbox");
  expect(agyAcpAllows(bypass, "work")).toBe(false);
  expect(codexSandbox("work")).toBe("workspace-write");
  expect(codexThreadPolicy("work").approvalPolicy).toBe("untrusted");
});

test("in a box a work turn has it whole; plan and the right hand keep theirs", () => {
  process.env[RUNNER_CONTAINED_ENV] = "1";
  expect(antigravityTurnArgs({ prompt: "oi" })).not.toContain("--sandbox");
  expect(antigravityTurnArgs({ prompt: "oi", chat: "c1" })).not.toContain("--sandbox");
  expect(antigravityTurnArgs({ prompt: "oi", profile: "plan" })).toContain("--sandbox");
  expect(antigravityTurnArgs({ prompt: "oi", locked: true })).toContain("--sandbox");
  expect(agyAcpAllows(bypass, "work")).toBe(true);
  expect(agyAcpAllows(bypass, "plan")).toBe(false);
  expect(codexSandbox("work")).toBe("danger-full-access");
  expect(codexSandbox("plan")).toBe("read-only");
  expect(codexThreadPolicy("work").approvalPolicy).toBe("never");
  expect(codexThreadPolicy("plan").approvalPolicy).toBe("untrusted");
});

test("the account's settings drop the terminal sandbox only for a boxed work turn", () => {
  const home = mkdtempSync(path.join(tmpdir(), "agy-box-"));
  try {
    const read = () => JSON.parse(readFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), "utf8"));
    process.env[RUNNER_CONTAINED_ENV] = "1";
    writeAgySettings(home, undefined, undefined, "work");
    expect(read()).toMatchObject({ enableTerminalSandbox: false, toolPermission: "always-proceed" });
    writeAgySettings(home, undefined, undefined, "plan");
    expect(read()).toMatchObject({ enableTerminalSandbox: true, toolPermission: "proceed-in-sandbox" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
