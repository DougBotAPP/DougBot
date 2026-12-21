import { expect, test } from "bun:test";
import { BROWSER_SCOPE, DESKTOP_SCOPE } from "../src/browser/types";
import { personalSurface } from "../src/desktop/control-session";

test("Mac control only offers already granted tools for the person's apps, screen and tab", () => {
  const listing = [
    { scope: BROWSER_SCOPE, name: "browser_do" },
    { scope: BROWSER_SCOPE, name: "person_browser_do" },
    { scope: DESKTOP_SCOPE, name: "desktop_do" },
    { scope: DESKTOP_SCOPE, name: "apps_read" },
    { scope: DESKTOP_SCOPE, name: "desktop_read", connectionId: "connector" },
    { scope: "connector", name: "apps_act" },
    { scope: BROWSER_SCOPE, name: "person_browser_devtools" },
  ];
  expect(listing.filter(personalSurface).map((t) => t.name)).toEqual(["person_browser_do", "desktop_do", "apps_read"]);
  expect([].filter(personalSurface)).toHaveLength(0);
});
