import { expect, test } from "bun:test";
import {
  APP_OAUTH_RETURN,
  appOAuthRedirect,
  desktopOAuthRedirect,
  desktopReturnPath,
  isAppReturn,
  isDesktopReturn,
  LEGACY_APP_OAUTH_RETURN,
  oauthReturnTo,
} from "../src/connectors/oauth-return";

test("returnTo: a path on our site, the phone app's marker, or the home page", () => {
  expect(oauthReturnTo("/settings?tab=connectors")).toBe("/settings?tab=connectors");
  expect(oauthReturnTo(APP_OAUTH_RETURN)).toBe(APP_OAUTH_RETURN);
  // Never another host.
  for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "app:other", "", undefined])
    expect(oauthReturnTo(bad)).toBe("/");
  expect(isAppReturn(oauthReturnTo(APP_OAUTH_RETURN))).toBe(true);
  // Phone builds from before doug-0207 still send the older marker, and it is still theirs.
  expect(oauthReturnTo(LEGACY_APP_OAUTH_RETURN)).toBe(LEGACY_APP_OAUTH_RETURN);
  expect(isAppReturn(oauthReturnTo(LEGACY_APP_OAUTH_RETURN))).toBe(true);
  expect(isAppReturn("/settings")).toBe(false);
});

test("the app's deep link is dougbot://, and carries state and code, or only the error", () => {
  const ok = new URL(appOAuthRedirect(APP_OAUTH_RETURN, { state: "s1", code: "c 2" }));
  expect(`${ok.protocol}//${ok.host}${ok.pathname}`).toBe("dougbot://connectors/oauth");
  expect(ok.searchParams.get("state")).toBe("s1");
  expect(ok.searchParams.get("code")).toBe("c 2");
  expect(appOAuthRedirect(APP_OAUTH_RETURN, { error: "access_denied" })).toBe(
    "dougbot://connectors/oauth?error=access_denied",
  );
});

test("a phone that started with the older marker goes back on the scheme its sign-in sheet waits for", () => {
  expect(appOAuthRedirect(LEGACY_APP_OAUTH_RETURN, { state: "s1", code: "c" })).toBe(
    "agenteschat://connectors/oauth?state=s1&code=c",
  );
  expect(appOAuthRedirect(LEGACY_APP_OAUTH_RETURN, { error: "access_denied" })).toBe(
    "agenteschat://connectors/oauth?error=access_denied",
  );
});

test("the desktop app's window: its marker with a path on our site, never another host", () => {
  expect(oauthReturnTo("desktop:/org/o1/settings/connectors")).toBe("desktop:/org/o1/settings/connectors");
  for (const bad of ["desktop://evil.example", "desktop:/\\evil.example", "desktop:https://evil.example", "desktop:"])
    expect(oauthReturnTo(bad)).toBe("desktop:/");
  expect(isDesktopReturn(oauthReturnTo("desktop:/settings"))).toBe(true);
  expect(isDesktopReturn("/settings")).toBe(false);
  expect(isDesktopReturn(APP_OAUTH_RETURN)).toBe(false);
  expect(isDesktopReturn(LEGACY_APP_OAUTH_RETURN)).toBe(false);
  expect(desktopReturnPath("desktop:/org/o1/settings/connectors")).toBe("/org/o1/settings/connectors");
});

test("the desktop app's deep link carries the organization with state and code, or the error", () => {
  const ok = new URL(desktopOAuthRedirect({ org: "o1", state: "s1", code: "c 2" }));
  expect(`${ok.protocol}//${ok.host}${ok.pathname}`).toBe("dougbot://desktop/connectors/oauth");
  expect([...ok.searchParams]).toEqual([
    ["org", "o1"],
    ["state", "s1"],
    ["code", "c 2"],
  ]);
  expect(desktopOAuthRedirect({ org: "o1", error: "access_denied" })).toBe(
    "dougbot://desktop/connectors/oauth?org=o1&error=access_denied",
  );
});
