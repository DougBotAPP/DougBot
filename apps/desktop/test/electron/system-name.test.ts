import { describe, expect, test } from "bun:test";
import { normalizeSystemName, readWindowsSystemName, WINDOWS_NAME_SCRIPT } from "../../electron/main/local-server";

describe("Windows systemName lookup", () => {
  test("returns the trimmed UTF-8 full name when PowerShell finds one", async () => {
    const calls: Array<{ file: string; args: readonly string[]; windowsHide: boolean }> = [];
    const name = await readWindowsSystemName(async (file, args, options) => {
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

  test("falls back to null when PowerShell returns empty, fails, or emits invalid characters", async () => {
    expect(await readWindowsSystemName(async () => "   ")).toBeNull();
    expect(
      await readWindowsSystemName(async () => {
        throw new Error("timeout");
      }),
    ).toBeNull();
    expect(normalizeSystemName("bad\u0007name")).toBeNull();
    expect(normalizeSystemName("a".repeat(101))).toBeNull();
    expect(normalizeSystemName("João\nExtra line")).toBe("João");
  });

  test("the status never waits on PowerShell: it is asked in the background, once", () => {
    const source = require("node:fs").readFileSync(
      require("node:path").join(import.meta.dir, "../../electron/main/local-server.ts"),
      "utf8",
    ) as string;
    const body = source.slice(source.indexOf("function systemName()"), source.indexOf("function unixSystemName()"));
    expect(body).toContain("void readWindowsSystemName()");
    expect(body).not.toContain("execFileSync");
  });
});
