import { describe, expect, test } from "bun:test";
import { portalEmbeddedHere, portalHere, projectManagementOff } from "../src/lib/sidebar-items";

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

describe("portalEmbeddedHere", () => {
  test("a workspace whose portal the server keeps manages its clients, whatever another workspace's bridge does", () => {
    expect(portalEmbeddedHere({ portal: true, portalEmbedded: true }, false)).toBe(true);
    expect(portalEmbeddedHere({ portal: true, portalEmbedded: false }, true)).toBe(false);
  });

  test("an older server says it for the whole server", () => {
    expect(portalEmbeddedHere({ portal: true }, true)).toBe(true);
    expect(portalEmbeddedHere({ portal: true }, undefined)).toBe(false);
  });
});

test("projectManagementOff: only a workspace that turned it off; an older server says nothing, and it is on", () => {
  expect(projectManagementOff({ projectManagement: false, portal: false })).toBe(true);
  expect(projectManagementOff({ projectManagement: true })).toBe(false);
  expect(projectManagementOff({ portal: false })).toBe(false);
  expect(projectManagementOff(undefined)).toBe(false);
});
