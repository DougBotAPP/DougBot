import { describe, expect, test } from "bun:test";
import { firstSignInStep, whereAction } from "../../src/features/auth/where";

describe("Onde fica o seu workspace? on the phone", () => {
  test("the Cloud: nothing to change on it, a move to it elsewhere; one's own server: its address screen", () => {
    expect(whereAction("cloud", true)).toBe("close");
    expect(whereAction("cloud", false)).toBe("cloud");
    expect(whereAction("own", true)).toBe("address");
    expect(whereAction("own", false)).toBe("address");
  });
});

describe("where Entrar opens", () => {
  const plain = { start: "in", invitation: false, viaEmail: false } as const;

  test("nothing said: the computer's QR code first", () => {
    expect(firstSignInStep(plain)).toBe("qr");
    expect(firstSignInStep({ ...plain, email: "" })).toBe("qr");
  });

  test("the e-mail first when something already says it is the way", () => {
    expect(firstSignInStep({ ...plain, start: "up" })).toBe("email");
    expect(firstSignInStep({ ...plain, email: "ada@team.com" })).toBe("email");
    expect(firstSignInStep({ ...plain, invitation: true })).toBe("email");
    expect(firstSignInStep({ ...plain, viaEmail: true })).toBe("email");
  });
});
