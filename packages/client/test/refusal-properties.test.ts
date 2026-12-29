import { expect, test } from "bun:test";
import { resources } from "@dougbot/i18n";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { array, forAll, pick, record } from "@dougbot/ui/testing/property";
import i18next from "i18next";
import { ApiError } from "../src/api/http";
import {
  authErrorText,
  errorText,
  KNOWN,
  oauthReturnText,
  providerRefusalText,
  runErrorText,
  runErrorWords,
  runFailureLine,
  signInRefusalText,
  supportLineOf,
  vaultConnectRefusal,
} from "../src/lib/errors";

const languages = LOCALE_CODES.map((lng) => {
  const i = i18next.createInstance();
  void i.init({ lng, resources, initAsync: false, fallbackLng: false, interpolation: { escapeValue: false } });
  return { lng, t: i.t.bind(i) };
});

// a8290fa027
test("stored code fragments and blank reasons never stand in for a sentence", () => {
  const space = pick(["", " ", "\r\n", "\t", "\u00a0"]);
  forAll(
    record({
      left: space,
      right: space,
      parts: array(pick(["not", "allowed", "fail2", "run", "busy"]), { min: 1 }),
      join: pick([".", "_"]),
    }),
    ({ left, right, parts, join }) => {
      const code = parts.join(join);
      expect(runErrorWords(left + code + right)).toBeNull();
      expect(runErrorWords(left + right)).toBeNull();
      const sentence = `${left}Could not finish ${code}.${right}`;
      expect(runErrorWords(sentence)).toBe(sentence);
    },
  );
});

test("run details interpolate literally without controlling the translator or leaking placeholders", () => {
  for (const { t, lng } of languages) {
    for (const detail of ["limit $&", "x.y", "a & b", "{{brain}}", "東京"]) {
      const params = { brain: "Codex", detail };
      const code = "run.cli_failed";
      const expected = t("agentPage.activity.errors.cli_failed", params);
      expect(runErrorText(t, code, { ...params, lng: "en", returnDetails: true })).toBe(expected);
      expect(runFailureLine(t, "Ada", { code, params: { ...params, returnDetails: true } }, lng)).toContain(detail);
      expect(runErrorText(t, code, { brain: "Codex" })).toBeNull();
    }
  }
});

// c8efcaf8c6, bc9dc9b998, bff13e6444, dc9d163355
test("sign-in errors distinguish unconfirmed accounts, unverified provider addresses and closed sign-up", () => {
  const reasons = {
    USER_ALREADY_EXISTS: "auth.refused.linked",
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "auth.refused.linked",
    INVALID_EMAIL: "errors.said.validEmail",
    PASSWORD_TOO_SHORT: "auth.passwordHelp",
    PASSWORD_TOO_LONG: "auth.passwordTooLong",
    INVALID_PASSWORD: "errors.reauth.password",
    account_not_linked: "auth.unconfirmed",
    provider_email_unverified: "auth.providerUnverified",
    SIGNUP_CLOSED: "auth.flow.closedRefused",
  } as const;
  for (const { t } of languages) {
    for (const [code, key] of Object.entries(reasons)) {
      for (const status of [400, 401, 403, 422]) {
        expect(authErrorText(t, { status, code, message: "RAW" })).toBe(t(key));
      }
      for (const emails of [true, false]) {
        const expected = t(!emails && code === "account_not_linked" ? "auth.unconfirmedNoEmail" : key);
        expect(providerRefusalText(t, code, emails)).toBe(expected);
        expect(signInRefusalText(t, code, emails)).toBe(expected);
      }
    }
    for (const code of Object.getOwnPropertyNames(Object.prototype)) {
      expect(providerRefusalText(t, code, true)).toBeNull();
      expect(signInRefusalText(t, code, false)).toBe(t("auth.refused.other"));
      expect(oauthReturnText(t, code)).toBe(t("oauthReturn.failed"));
    }
  }
});

// 1366d6fa78
test("support follows the server's address, then hosting, and waits for configuration", () => {
  expect(supportLineOf(undefined)).toBeNull();
  for (const workspaceComputer of [true, false])
    for (const supportEmail of [null, "", "dev@example.org", "a+b@example.org"]) {
      expect(supportLineOf({ workspaceComputer, supportEmail })).toEqual(
        supportEmail ? { email: supportEmail } : workspaceComputer ? null : "ask",
      );
    }
});

// accdcbe846
test("a widget names the wait it received regardless of the HTTP status", () => {
  for (const { t, lng } of languages) {
    for (const [code, source, key] of [
      ["busy", null, "widgets.wait.busy"],
      ["computer", null, "widgets.wait.computer"],
      ["budget", "budget", "widgets.wait.budgetSoon"],
      ["plan_limit", "plan", "widgets.wait.planUnknown"],
      ["outage", null, "presence.agent.provider_down"],
      ["unknown", "budget", "widgets.wait.planUnknown"],
    ] as const) {
      for (const status of [400, 403, 409, 429])
        for (const name of ["Ana", "a & b", "東京"]) {
          expect(
            errorText(t, new ApiError(status, "widget.waiting", "RAW", { code, source, agentName: name }), lng),
          ).toBe(t(key, { name }));
        }
    }
  }
});

// 4a1169f027
test("a password manager uses its own refusal where available, then the common translation", () => {
  for (const { t, lng } of languages) {
    for (const code of Object.keys(KNOWN).filter((c) => c.startsWith("vault.source."))) {
      for (const kind of ["onepassword", "bitwarden", "unknown"]) {
        const err = new ApiError(400, code, "RAW");
        const own = t(`vault.source.${kind}.error.${code.slice("vault.source.".length)}`, { defaultValue: "" });
        expect(vaultConnectRefusal(t, kind, err, lng)).toBe(own || errorText(t, err, lng));
      }
    }
  }
});
