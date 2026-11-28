import { describe, expect, test } from "bun:test";
import { requestUseOf, toolUseOf } from "../../runner/tool-use";

describe("toolUseOf", () => {
  test("a brain's own computer use tools", () => {
    expect(toolUseOf("computer_use")).toBe("computer");
    expect(toolUseOf("computer")).toBe("computer");
    expect(toolUseOf("mcp__computer-use__left_click")).toBe("computer");
    expect(toolUseOf("mcp__cua__screenshot")).toBe("computer");
    expect(toolUseOf("desktop_do")).toBe("computer");
  });

  test("a brain's own browser tools", () => {
    expect(toolUseOf("browser_use")).toBe("browser");
    expect(toolUseOf("mcp__claude-in-chrome__navigate")).toBe("browser");
    expect(toolUseOf("mcp__playwright__browser_click")).toBe("browser");
    expect(toolUseOf("browser_do")).toBe("browser");
  });

  test("everything else is neither", () => {
    for (const name of [
      "Bash",
      "Read",
      "Write",
      "TodoWrite",
      "shell",
      "file_change",
      "image_generation",
      "",
      "mcp__github__create_pull_request",
      "mcp__screenplay__write",
    ]) {
      expect(toolUseOf(name)).toBeNull();
    }
  });
});

describe("requestUseOf", () => {
  test("our desktop and browser requests", () => {
    expect(requestUseOf("desktop.act")).toBe("computer");
    expect(requestUseOf("desktop.look")).toBe("computer");
    expect(requestUseOf("browser.batch")).toBe("browser");
    expect(requestUseOf("desktop.session.start")).toBeNull();
    expect(requestUseOf("exec")).toBeNull();
  });
});
