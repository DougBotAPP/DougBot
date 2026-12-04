import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { probePushSupport, pushNeverHere, pushRefusal } from "../../src/lib/push-support";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

/** What expo-notifications rejects with on an Android app built without Firebase. */
const NO_FIREBASE = new Error(
  "Unable to get Firebase Messaging instance. Did you configure `googleServicesFile` path in app config? Make sure to complete the guide at https://docs.expo.dev/push-notifications/fcm-credentials/ : Default FirebaseApp is not initialized in this process",
);

/** An APK with no Firebase never gets a token: the app must not send anyone to the phone's settings for it. */
describe("an app that can't get notifications on this phone", () => {
  test("no Firebase, or no Google services, is for good; a network trouble is not", () => {
    expect(pushNeverHere(NO_FIREBASE)).toBe(true);
    expect(pushNeverHere(new Error("Fetching the token failed: java.io.IOException: MISSING_INSTANCEID_SERVICE"))).toBe(
      true,
    );
    expect(pushNeverHere(new Error("Fetching the token failed: java.io.IOException: SERVICE_NOT_AVAILABLE"))).toBe(
      false,
    );
  });

  test("Android asks the system once; an iPhone's app is never asked", async () => {
    const fails = (error: Error) => () => Promise.reject(error);
    expect(await probePushSupport("android", fails(NO_FIREBASE))).toBe(false);
    expect(await probePushSupport("android", fails(new Error("SERVICE_NOT_AVAILABLE")))).toBe(true);
    expect(await probePushSupport("android", () => Promise.resolve({ data: "t" }))).toBe(true);
    let asked = 0;
    expect(await probePushSupport("ios", async () => asked++)).toBe(true);
    expect(asked).toBe(0);
  });

  test("the phone's settings are offered only where its permission is what's off", () => {
    expect(pushRefusal(false, "granted")).toBe("unsupported");
    expect(pushRefusal(false, "denied")).toBe("unsupported");
    expect(pushRefusal(true, "denied")).toBe("off");
    expect(pushRefusal(true, "granted")).toBe("failed");
  });

  test("nothing invites there, no permission is asked, and Notificações says it instead of a switch", () => {
    const lib = src("lib/push.ts");
    expect(lib.indexOf("if (!(await pushSupported())) return false;")).toBeGreaterThan(0);
    expect(lib.indexOf("if (!(await pushSupported())) return false;")).toBeLessThan(
      lib.indexOf("requestPermissionsAsync"),
    );
    const provider = src("providers/push.tsx");
    expect(provider).toContain('answer: invites && pushOfferDue(state, "answer"),');
    expect(provider).toContain('approval: invites && pushOfferDue(state, "approval"),');
    expect(provider).toContain("const invites = supported === true;");
    const page = src("features/me/PreferencePages.tsx");
    expect(page).toContain("push.supported === false ? (");
    expect(page).toContain('sub={t("mobile.me.pushNoneHow")}');
    expect(page).toContain('if (why === "unsupported")');
  });
});
