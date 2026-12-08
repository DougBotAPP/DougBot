import { describe, expect, it } from "bun:test";
import manifest from "../static/manifest.json";

/*
 * What Chrome takes in the manifest (docs/adr/doug-0079-person-browser.md, addendum 2026-12-08). Chrome refuses
 * "debugger" as an optional permission: `permissions.request` for it fails with "Only permissions specified in the
 * manifest may be requested", so Allow in the panel did nothing. Agents in the person's tabs need it and every site
 * from the install on.
 */
const NEVER_OPTIONAL = ["debugger", "devtools", "proxy", "tts", "ttsEngine", "wallpaper"];

describe("manifest", () => {
  it("asks for the debugger at install, never as an optional permission", () => {
    expect(manifest.permissions).toContain("debugger");
    const optional = (manifest as { optional_permissions?: string[] }).optional_permissions ?? [];
    for (const name of NEVER_OPTIONAL) expect(optional).not.toContain(name);
  });

  it("reaches every site from the install on, so marking a page asks nothing after a click", () => {
    expect((manifest as { host_permissions?: string[] }).host_permissions).toEqual(["<all_urls>"]);
  });
});
