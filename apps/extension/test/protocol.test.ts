import { describe, expect, test } from "bun:test";
import {
  cleanAnnotation,
  cleanAnnotations,
  cleanRead,
  cleanViewport,
  localNetworkHost,
  originPattern,
  serverCandidates,
  serverOrigin,
  siteMessage,
  TAG,
  tabInfo,
  webUrl,
} from "../src/protocol";

describe("the site's messages", () => {
  test("only tagged messages of a known type pass", () => {
    expect(siteMessage({ [TAG]: 1, type: "ready" })).toEqual({ type: "ready" });
    expect(siteMessage({ [TAG]: 1, type: "read-page" })).toEqual({ type: "read-page" });
    expect(siteMessage({ [TAG]: 1, type: "annotate-start" })).toEqual({ type: "annotate-start" });
    expect(siteMessage({ [TAG]: 1, type: "annotate-stop" })).toEqual({ type: "annotate-stop" });
    expect(siteMessage({ [TAG]: 1, type: "annotate-capture" })).toEqual({ type: "annotate-capture" });
    expect(siteMessage({ type: "ready" })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "exec", code: "x" })).toBeNull();
    expect(siteMessage("ready")).toBeNull();
  });

  test("annotation pin messages check bounds and trim notes", () => {
    expect(siteMessage({ [TAG]: 1, type: "annotate-remove", index: 3 })).toEqual({ type: "annotate-remove", index: 3 });
    expect(siteMessage({ [TAG]: 1, type: "annotate-remove", index: 0 })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "annotate-remove", index: 11 })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "annotate-remove", index: 1.5 })).toBeNull();

    expect(siteMessage({ [TAG]: 1, type: "annotate-note", index: 2, note: "  mudar cor  " })).toEqual({
      type: "annotate-note",
      index: 2,
      note: "mudar cor",
    });
    expect(siteMessage({ [TAG]: 1, type: "annotate-note", index: 1, note: "a".repeat(2000) })).toEqual({
      type: "annotate-note",
      index: 1,
      note: "a".repeat(1000),
    });
    expect(siteMessage({ [TAG]: 1, type: "annotate-note", index: 0, note: "x" })).toBeNull();
    expect(siteMessage({ [TAG]: 1, type: "annotate-note", index: 1, note: 123 })).toBeNull();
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
  test("a self-hosted server on the person's network is tried on http first, then https", () => {
    expect(serverCandidates("192.168.0.10:3000")).toEqual(["http://192.168.0.10:3000", "https://192.168.0.10:3000"]);
    expect(serverCandidates("10.0.0.5")).toEqual(["http://10.0.0.5", "https://10.0.0.5"]);
    expect(serverCandidates("172.20.1.2:8080")[0]).toBe("http://172.20.1.2:8080");
    expect(serverCandidates("100.101.102.103:3000")[0]).toBe("http://100.101.102.103:3000");
    expect(serverCandidates("doug.local:3000")[0]).toBe("http://doug.local:3000");
    expect(serverCandidates("doug:3000")).toEqual(["http://doug:3000", "https://doug:3000"]);
    expect(serverCandidates("doug.empresa.com")).toEqual(["https://doug.empresa.com", "http://doug.empresa.com"]);
    expect(serverCandidates("8.8.8.8")[0]).toBe("https://8.8.8.8");
    expect(serverCandidates("172.32.0.1")[0]).toBe("https://172.32.0.1");
  });
  test("a typed scheme is kept as the only one", () => {
    expect(serverCandidates("https://192.168.0.10:3000/login")).toEqual(["https://192.168.0.10:3000"]);
    expect(serverCandidates("http://doug.empresa.com")).toEqual(["http://doug.empresa.com"]);
    expect(serverCandidates("doug")).toEqual([]);
  });
  test("what counts as the person's own network", () => {
    for (const host of [
      "localhost",
      "127.0.0.1",
      "[::1]",
      "192.168.1.1",
      "10.1.2.3",
      "172.16.0.1",
      "nas.lan",
      "x.home.arpa",
      "pc",
    ])
      expect(localNetworkHost(host)).toBe(true);
    for (const host of ["dougbot.app", "8.8.8.8", "172.15.0.1", "100.200.0.1", "local.com"])
      expect(localNetworkHost(host)).toBe(false);
  });
  test("the permission pattern has no port", () => {
    expect(originPattern("http://localhost:3000")).toBe("http://localhost/*");
    expect(originPattern("https://dougbot.app")).toBe("https://dougbot.app/*");
  });
});

describe("tabs, pages, and annotations", () => {
  test("only web pages are told to the site", () => {
    expect(tabInfo({ url: "chrome://newtab", title: "New tab" })).toBeNull();
    expect(tabInfo(undefined)).toBeNull();
    expect(tabInfo({ url: "https://example.com/", title: "" })).toEqual({
      url: "https://example.com/",
      title: "example.com",
    });
  });

  test("a read page is cut to its limits and keeps viewport and up to 10 annotations", () => {
    const page = cleanRead({
      url: "https://e.com",
      title: " T ",
      selection: "",
      text: "x".repeat(40_000),
      viewport: { width: 1280.4, height: 720.2, dpr: 2 },
      annotations: Array.from({ length: 12 }, (_, i) => ({
        index: i + 1,
        note: `Pin ${i + 1}`,
        tag: "DIV",
        selector: `#item-${i + 1}`,
        rect: { x: 10.25, y: 20.75, width: 80, height: 30 },
        framework: { kind: "react", component: "Card", source: { file: "src/Card.tsx", line: 12 } },
      })),
    });
    expect(page?.title).toBe("T");
    expect(page?.selection).toBeUndefined();
    expect(page?.text?.length).toBe(30_000);
    expect(page?.viewport).toEqual({ width: 1280, height: 720, dpr: 2 });
    expect(page?.annotations?.length).toBe(10);
    expect(page?.annotations?.[0]?.tag).toBe("div");
    expect(page?.annotations?.[0]?.rect).toEqual({ x: 10.3, y: 20.8, width: 80, height: 30 });
    expect(page?.annotations?.[0]?.framework?.component).toBe("Card");
    expect(cleanRead({ url: "file:///etc/passwd", title: "x" })).toBeNull();
    expect(webUrl("https://e.com")).toBe("https://e.com/");
  });

  test("cleanAnnotation and cleanViewport reject malformed input", () => {
    expect(cleanViewport({ width: 0, height: 720 })).toBeUndefined();
    expect(cleanViewport({ width: Number.NaN, height: 720 })).toBeUndefined();
    expect(cleanAnnotation({ selector: "", rect: { x: 0, y: 0, width: 10, height: 10 } }, 1)).toBeNull();
    expect(cleanAnnotation({ selector: "div", rect: null }, 1)).toBeNull();
    expect(cleanAnnotations([])).toBeUndefined();
  });
});
