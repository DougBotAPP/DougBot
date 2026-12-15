import { expect, test } from "bun:test";
import { isLabPathMode, isOpencodeFreeModel, LAB_MODELS, LAB_PATH_MODES, labModelOf } from "../src/plans";

/** The cheap models that run as OpenCode on the agent's computer (docs/adr/doug-0109-cheap-models-lab-path.md). */

test("DeepSeek V4.1 Flash is the same model under every name the catalog and the aggregators give it", () => {
  for (const id of [
    // The maker's own id.
    "deepseek-flash",
    // OpenDesign Go, its batch variant, and Command Code's and OpenRouter's prefixes (ADR 0186, 0174).
    "opendesign:deepseek-v4.1-flash",
    "opendesign:deepseek-v4.1-flash-eco",
    "commandcode:deepseek/deepseek-v4.1-flash",
    "deepseek/deepseek-v4.1-flash",
    // A workspace's own endpoint names it by its build (ADR 0146).
    "custom:ce827054-d732-4580-a7b1-3354210ab192:deepseek-v4-1-flash-261017",
    "custom:ce827054-d732-4580-a7b1-3354210ab192:deepseek-v4-1-flash-261214",
    "DeepSeek-V4.1-Flash",
  ]) {
    expect(labModelOf(id)?.label).toBe("DeepSeek V4.1 Flash");
  }
  expect(labModelOf("deepseek-flash")?.free).toBe("opencode/deepseek-v4.1-flash-free");
});

test("a model nobody measured on that path is never taken for one", () => {
  for (const id of [
    // Other DeepSeek models: its V4 Flash and V4 Pro are not V4.1 Flash.
    "opendesign:deepseek-v4-flash",
    "deepseek-v4-pro",
    "opendesign:deepseek-v4-pro",
    "commandcode:deepseek/deepseek-v4.1-flash-fast",
    // Cheap, but not measured.
    "opendesign:mimo-v2.6-pro",
    "glm-5.3-flash",
    "claude-sonnet-5-5",
    // "Automático" picks per task: nothing fixed to map.
    "auto",
    "",
  ]) {
    expect(labModelOf(id)).toBeNull();
  }
  expect(labModelOf(null)).toBeNull();
  expect(labModelOf(undefined)).toBeNull();
});

test("every lab model's free variant is a model of OpenCode's free tier", () => {
  expect(LAB_MODELS.length).toBeGreaterThan(0);
  for (const m of LAB_MODELS) expect(isOpencodeFreeModel(m.free)).toBe(true);
});

test("a workspace's lab-path mode is off or free, and anything else reads as none", () => {
  expect(LAB_PATH_MODES).toEqual(["off", "free"]);
  expect(isLabPathMode("free")).toBe(true);
  expect(isLabPathMode("off")).toBe(true);
  expect(isLabPathMode("any")).toBe(false);
  expect(isLabPathMode(null)).toBe(false);
  expect(isLabPathMode(undefined)).toBe(false);
});
