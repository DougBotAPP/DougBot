import { describe, expect, test } from "bun:test";
import { parseGoogleBundles } from "@dougbot/config";

// docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17: an operator who offers an area
// offers reading it alone too, and Drive is one bundle or the other.
describe("CONNECTOR_GOOGLE_BUNDLES", () => {
  test("the default offers every area, each with its read-only bundle", () => {
    expect(parseGoogleBundles("")).toEqual(["calendar_read", "calendar", "drive", "gmail_read", "gmail"]);
  });

  test("a listed area brings its read-only bundle; drive_file stays alone", () => {
    expect(parseGoogleBundles("calendar,drive_file")).toEqual(["calendar_read", "calendar", "drive_file"]);
    expect(parseGoogleBundles("gmail_read")).toEqual(["gmail_read"]);
    expect(parseGoogleBundles("drive,drive_file")).toEqual(["drive"]);
  });
});
