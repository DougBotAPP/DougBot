/**
 * Whether this app can ever get a push token on this phone, and what to say when turning notifications on didn't
 * work. Android takes pushes only through Firebase: an APK built with no Firebase configuration (`GOOGLE_SERVICES_JSON`,
 * `app.config.ts`), or a phone with no Google services, never gets a token, and no switch in the phone's settings
 * changes that. A network trouble is something else, tried again. Pure, so it is tested without the native modules.
 */
const NEVER_HERE =
  /Firebase Messaging instance|googleServicesFile|FirebaseApp is not initialized|MISSING_INSTANCEID_SERVICE/i;

/** The system's refusal of a token that no retry fixes. */
export const pushNeverHere = (error: unknown) =>
  NEVER_HERE.test(error instanceof Error ? error.message : String(error));

/** Asks the system for a token: false only when it will never give one. An iPhone's app always can. */
export async function probePushSupport(platform: string, token: () => Promise<unknown>): Promise<boolean> {
  if (platform !== "android") return true;
  try {
    await token();
    return true;
  } catch (error) {
    return !pushNeverHere(error);
  }
}

/**
 * Why turning notifications on didn't register this phone: the app can't get them here, the system's permission is
 * off (its settings fix it), or it is allowed and the registration didn't go through (trying again may).
 */
export function pushRefusal(supported: boolean, permission: "granted" | "denied" | "undetermined") {
  if (!supported) return "unsupported" as const;
  return permission === "granted" ? ("failed" as const) : ("off" as const);
}
