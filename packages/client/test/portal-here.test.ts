import { describe, expect, test } from "bun:test";
import { portalHere } from "../src/lib/sidebar-items";

/** The one check the web and the phone app read for the approval portal in a workspace (ADR 9001 §18). */
describe("portalHere", () => {
  test("the server has one and it is this workspace's: the portal shows", () => {
    expect(portalHere({ portal: true }, true)).toBe(true);
  });

  test("another workspace's, or none on the server: Portal says 'Em breve'", () => {
    expect(portalHere({ portal: false }, true)).toBe(false);
    expect(portalHere({ portal: true }, false)).toBe(false);
    expect(portalHere({ portal: true }, undefined)).toBe(false);
    expect(portalHere(null, undefined)).toBe(false);
  });

  test("an older server that says nothing per workspace: wherever it has one", () => {
    expect(portalHere({}, true)).toBe(true);
    expect(portalHere(undefined, true)).toBe(true);
  });
});
