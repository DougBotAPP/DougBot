import { describe, expect, test } from "bun:test";
import { normalizeSystemName, readWindowsSystemName, WINDOWS_NAME_SCRIPT } from "../../electron/main/local-server";

describe("Windows systemName lookup", () => {
  test("returns the trimmed UTF-8 full name when PowerShell finds one", () => {
    const calls: Array<{ file: string; args: readonly string[]; windowsHide: boolean }> = [];
    const name = readWindowsSystemName((file, args, options) => {
      calls.push({ file, args, windowsHide: options.windowsHide });
      return "  Ana Beatriz São José \r\n";
    });
    expect(name).toBe("Ana Beatriz São José");
    expect(calls[0]?.file).toBe("powershell.exe");
    expect(calls[0]?.windowsHide).toBe(true);
    expect(calls[0]?.args).toContain("-NoProfile");
    expect(calls[0]?.args).toContain("-NonInteractive");
    expect(WINDOWS_NAME_SCRIPT).toContain("LocalAccount=True");
    expect(WINDOWS_NAME_SCRIPT).toContain("UTF8");
  });

  test("falls back to null when PowerShell returns empty, throws, or emits invalid characters", () => {
    expect(readWindowsSystemName(() => "   ")).toBeNull();
    expect(
      readWindowsSystemName(() => {
        throw new Error("timeout");
      }),
    ).toBeNull();
    expect(normalizeSystemName("bad\u0007name")).toBeNull();
    expect(normalizeSystemName("a".repeat(101))).toBeNull();
    expect(normalizeSystemName("João\nExtra line")).toBe("João");
  });
});
