import { describe, expect, test } from "bun:test";
import { boxSwitch } from "../../runner/box";
import { boxEnv } from "../../runner/selinux";

describe("the box under SELinux", () => {
  test("enforcing: no box, said in the log", () => {
    const lines: string[] = [];
    const env = boxEnv((line) => lines.push(line), { PATH: "/usr/bin" }, "1");
    expect(boxSwitch(env, "/nowhere").off).toBe(true);
    expect(env.PATH).toBe("/usr/bin");
    expect(lines[0]).toContain("SELinux is enforcing");
  });

  test("permissive or no SELinux: the environment as it was", () => {
    for (const enforce of ["0", null]) {
      const env = { PATH: "/usr/bin" };
      expect(boxEnv(() => {}, env, enforce)).toBe(env);
    }
  });
});
