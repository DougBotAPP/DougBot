import { describe, expect, test } from "bun:test";
import { cleanRead, originPattern, serverOrigin, siteMessage, TAG, tabInfo, webUrl } from "../src/protocol";

describe("the site's messages", () => {
  test("only tagged messages of a known type pass", () => {
    expect(siteMessage({ [TAG]: 1, type: "ready" })).toEqual({ type: "ready" });
    expect(siteMessage({ [TAG]: 1, type: "read-page" })).toEqual({ type: "read-page" });
    expect(siteMessage({ type: "ready" })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "exec", code: "x" })).toBeNull();
    expect(siteMessage("ready")).toBeNull();
  });
  test("a link opens only when it is a web address", () => {
    expect(siteMessage({ [TAG]: 1, type: "open", url: "https://example.com/a b" })).toEqual({
      type: "open",
      url: "https://example.com/a%20b",
    });
    expect(siteMessage({ [TAG]: 1, type: "open", url: "javascript:alert(1)" })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "open", url: "chrome://settings" })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "open", url: `https://e.com/${"a".repeat(3000)}` })).toBeNull();
  });
});

describe("the server's address", () => {
  test("what a person types becomes an origin", () => {
    expect(serverOrigin("dougbot.app")).toBe("https://dougbot.app");
    expect(serverOrigin(" https://dougbot.app/org/x?y=1 ")).toBe("https://dougbot.app");
    expect(serverOrigin("localhost:3000")).toBe("http://localhost:3000");
    expect(serverOrigin("http://192.168.0.10:3000")).toBe("http://192.168.0.10:3000");
    expect(serverOrigin("ftp://dougbot.app")).toBeNull();
    expect(serverOrigin("doug")).toBeNull();
    expect(serverOrigin("")).toBeNull();
  });
  test("the permission pattern has no port", () => {
    expect(originPattern("http://localhost:3000")).toBe("http://localhost/*");
    expect(originPattern("https://dougbot.app")).toBe("https://dougbot.app/*");
  });
});

describe("tabs and pages", () => {
  test("only web pages are told to the site", () => {
    expect(tabInfo({ url: "chrome://newtab", title: "New tab" })).toBeNull();
    expect(tabInfo(undefined)).toBeNull();
    expect(tabInfo({ url: "https://example.com/", title: "" })).toEqual({
      url: "https://example.com/",
      title: "example.com",
    });
  });
  test("a read page is cut to its limits", () => {
    const page = cleanRead({ url: "https://e.com", title: " T ", selection: "", text: "x".repeat(40_000) });
    expect(page?.title).toBe("T");
    expect(page?.selection).toBeUndefined();
    expect(page?.text?.length).toBe(30_000);
    expect(cleanRead({ url: "file:///etc/passwd", title: "x" })).toBeNull();
    expect(webUrl("https://e.com")).toBe("https://e.com/");
  });
});
