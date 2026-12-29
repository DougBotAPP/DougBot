import { describe, expect, test } from "bun:test";
import { setsCredential } from "../src/names";

describe("setsCredential", () => {
  test("detects real credential assignments and ignores placeholders, ALL_CAPS and code references", () => {
    expect(setsCredential("API_KEY=sk_live_abc123456")).toBe(true);
    expect(setsCredential('{"password": "hunter2_real"}')).toBe(true);
    expect(setsCredential("DB_SENHA: minhaSenha99")).toBe(true);
    expect(setsCredential("token = ghp_a1b2c3d4e5f6")).toBe(true);

    // Placeholders, ALL_CAPS constants, and code expressions are ignored.
    expect(setsCredential("API_KEY=YOUR_API_KEY_HERE")).toBe(false);
    expect(setsCredential("password: changeme123")).toBe(false);
    expect(setsCredential("token=xxx123456")).toBe(false);
    expect(setsCredential("secret_key: SOME_ENV_CONSTANT_1")).toBe(false);
    expect(setsCredential("token: process.env.TOKEN")).toBe(false);
    expect(setsCredential("password: <enter-here>")).toBe(false);
    expect(setsCredential("token: short")).toBe(false);
  });

  test("resets regex lastIndex cleanly across repeated calls with early exit", () => {
    const firstMatchWithTail = `API_KEY=realSecret123\n${"token: YOUR_TOKEN_PLACEHOLDER\n".repeat(100)}`;
    // Repeated invocations must stay deterministic after short-circuiting on the first match.
    for (let i = 0; i < 10; i++) {
      expect(setsCredential(firstMatchWithTail)).toBe(true);
      expect(setsCredential("token: realVal123")).toBe(true);
      expect(setsCredential("token: PLACEHOLDER_ONLY")).toBe(false);
    }
    // Real credential after earlier placeholders still matches.
    expect(setsCredential("token: YOUR_TOKEN\npassword: REAL_CONST\nsecret_key: s3cr3tVal!")).toBe(true);
  });
});
