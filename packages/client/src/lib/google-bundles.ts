import type { GoogleBundleId } from "@dougbot/ui/google-bundles";
import type { TFunction } from "i18next";

/**
 * Google's permission bundles in the apps (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17): the
 * rules are the server's own (`@dougbot/ui/google-bundles`), the words are here, the same on the web and the phone.
 */
export {
  type GoogleBundleId,
  googleBundleLocked,
  googleBundlesCover,
  googlePicksExactly,
  initialGoogleBundles,
  isGoogleBundle,
  toggleGoogleBundle,
} from "@dougbot/ui/google-bundles";

/** A bundle's name on the picker: what it lets the agents do. */
export function googleBundleLabel(t: TFunction, bundle: GoogleBundleId): string {
  switch (bundle) {
    case "calendar_read":
      return t("connectFlow.googleBundles.bundles.calendar_read.label");
    case "calendar":
      return t("connectFlow.googleBundles.bundles.calendar.label");
    case "drive_file":
      return t("connectFlow.googleBundles.bundles.drive_file.label");
    case "drive":
      return t("connectFlow.googleBundles.bundles.drive.label");
    case "gmail_read":
      return t("connectFlow.googleBundles.bundles.gmail_read.label");
    case "gmail":
      return t("connectFlow.googleBundles.bundles.gmail.label");
  }
}

/** Whether the picked bundles read or write mail: Gmail's privacy note shows. */
export const picksGmail = (bundles: readonly string[]) => bundles.includes("gmail") || bundles.includes("gmail_read");
