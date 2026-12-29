import { expect, test } from "bun:test";
import { ConfigError, type EnvVarName, envVars, loadConfig, redactConfig, testConfig } from "../src";

const flag = "fixture-".repeat(6);
const base = { DATABASE_URL: "postgres://unused/test", DOUGBOT_SECRET: flag };

function accepted(input: Record<string, string>) {
  try {
    testConfig(input);
    return true;
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return false;
  }
}

// 8419ccbe16, af01490422, 58b6a3574c. Official links and sender defaults follow the host. A
// self-hosted company gets its own pages, and each explicit value wins independently.
test("host, company and individual overrides independently determine legal pages and mail", () => {
  for (const domain of ["dougbot.app", "agentes.chat"])
    for (const prefix of ["", "www.", "app.", "other."])
      for (const company of ["", "Test Company"])
        for (let mask = 0; mask < 8; mask++) {
          const host = prefix + domain;
          const origin = `https://${host}:8443`;
          const official = prefix !== "other.";
          const custom = {
            TERMS_URL: mask & 1 ? "https://example.org/t" : "",
            PRIVACY_URL: mask & 2 ? "https://example.org/p" : "",
            EMAIL_FROM: mask & 4 ? "custom@example.org" : "",
          };
          const c = testConfig({ PUBLIC_URL: `${origin}/`, LEGAL_COMPANY_NAME: company, ...custom });
          const path = (cloud: string, own: string) =>
            official ? `${origin}/${cloud}` : company ? `${origin}/${own}` : undefined;
          expect([c.TERMS_URL, c.PRIVACY_URL, c.EMAIL_FROM]).toEqual([
            custom.TERMS_URL || path("terms", "termos"),
            custom.PRIVACY_URL || path("privacy", "privacidade"),
            custom.EMAIL_FROM || (official ? `DougBot <ping@${domain}>` : undefined),
          ]);
        }
});

// 035f517b65. A present value that normalizes to empty must still be validated.
test("an absent apps domain is optional but an empty normalized domain is invalid", () => {
  for (const pad of ["", " ", "\t", "   "])
    for (const raw of ["", "*.", "*. ", "."]) {
      const value = pad + raw + pad;
      expect(accepted({ APPS_DOMAIN: value })).toBe(value === "");
      expect(testConfig({ APPS_DOMAIN: `${pad}*.Example.NET.${pad}` }).APPS_DOMAIN).toBe("example.net");
    }
});

// 284559b675. Workspace provisioning and a server-wide host computer are exclusive.
test("workspace computer provisioning respects mode, signup and operator availability", () => {
  for (const mode of ["off", "server", "external"])
    for (const host of [false, true])
      for (const operator of [false, true])
        for (const signup of [false, true]) {
          const input = {
            MACHINE_PROVISIONING: mode,
            HOST_COMPUTER_TOKEN: host ? flag : "",
            OPERATOR_API_TOKEN: operator ? flag : "",
            ALLOW_SIGNUP: String(signup),
          };
          expect(accepted(input)).toBe((!host || (!signup && mode === "off")) && (mode !== "external" || operator));
        }
});

test("production defaults never carry over to an implicit development or test service", () => {
  const keys = ["MARKETPLACE_FEED_URL", "MODEL_FEED_URL", "WALLET_RELAY_URL", "AGENT_MAIL_RELAY_URL"] as const;
  for (const mode of ["", "test", "development", "production"])
    for (let n = 0; n < 4 ** keys.length; n++) {
      const values = keys.map((_, i) => [undefined, "", "off", "https://example.org/custom/"][(n >> (2 * i)) & 3]);
      const env = Object.fromEntries(keys.map((key, i) => [key, values[i]]));
      const config = loadConfig({ ...base, NODE_ENV: mode, ...env });
      for (const [i, key] of keys.entries()) {
        const value = values[i];
        const expected =
          value === "off"
            ? "off"
            : value
              ? i < 2
                ? "https://example.org"
                : "https://example.org/custom"
              : mode === "production"
                ? envVars[key].schema.parse(undefined)
                : "off";
        expect(config[key]).toBe(expected);
      }
    }
});

test("each partial service pair is rejected and the presence of the other pairs is independent", () => {
  const pairs = [
    ["APPROVAL_PORTAL_URL", "APPROVAL_PORTAL_TOKEN"],
    ["ZIM_MEDIA_URL", "ZIM_MEDIA_SECRET"],
    ["PHONE_SERVICE_URL", "PHONE_SERVICE_SECRET"],
    ["BILLING_URL", "BILLING_LINK_SECRET"],
    ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"],
  ] as const;
  for (let n = 0; n < 4 ** pairs.length; n++) {
    const env: Record<string, string> = {};
    let complete = true;
    for (const [i, [url, key]] of pairs.entries()) {
      const choice = (n >> (2 * i)) & 3;
      env[url] = choice & 1 ? "https://example.org" : "";
      env[key] = choice & 2 ? flag : "";
      if (choice === 1 || choice === 2) complete = false;
    }
    expect(accepted(env)).toBe(complete);
  }
});

test("slot allocations always leave a normal job and start within the ceiling", () => {
  for (let max = 1; max <= 6; max++)
    for (let quick = 0; quick <= 7; quick++)
      for (let cap = 0; cap <= 7; cap++) {
        expect(
          accepted({
            OUTBOX_MAX_IN_FLIGHT: String(max),
            OUTBOX_QUICK_SLOTS: String(quick),
            OUTBOX_MAX_IN_FLIGHT_CEILING: cap ? String(cap) : "",
          }),
        ).toBe(quick < max && (!cap || cap >= max));
      }
});

test("all documented variables keep their input order, defaults, and diagnostic masks", () => {
  const names = Object.keys(envVars) as EnvVarName[];
  const empty = Object.fromEntries(names.map((name) => [name, ""]));
  const parsed = loadConfig({ ...empty, ...base });
  expect(parsed).toEqual(loadConfig(base));
  const redacted = redactConfig(parsed);
  expect(Object.keys(redacted)).toEqual(names);
  for (const name of names)
    expect(redacted[name]).toEqual("secret" in envVars[name] && envVars[name].secret ? "********" : parsed[name]);
  parsed.BROWSER_EXTENSION_IDS.splice(0);
  expect(loadConfig(base).BROWSER_EXTENSION_IDS.length).toBeGreaterThan(0);
});
