import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IOS_APP_SCHEMES } from "../app.config";
import {
  APP_LINK_SITES,
  appleMapsUrl,
  googleMapsAppUrl,
  isShortMapsLink,
  type LinkSystem,
  linkRoute,
  mapsPlace,
  openLinkWith,
} from "../src/lib/link-routes";

const src = (file: string) => readFileSync(join(import.meta.dir, "../src", file), "utf8");

/** A system that records what it was asked, with Google Maps installed or not. */
function fakeSystem(os: "ios" | "android", googleMaps = false, follows: string | null = null) {
  const calls: string[] = [];
  const sys: LinkSystem = {
    os,
    openURL: async (url) => void calls.push(`open ${url}`),
    canOpenURL: async (url) => {
      calls.push(`can ${url}`);
      return googleMaps && url === "comgooglemaps://";
    },
    openBrowser: async (url) => void calls.push(`browser ${url}`),
    follow: async (url) => {
      calls.push(`follow ${url}`);
      return follows;
    },
  };
  return { sys, calls };
}

describe("which links open in their own app", () => {
  test("every site the owner listed, on its own host, a subdomain and a path", () => {
    const app = [
      "https://www.instagram.com/p/C123/",
      "https://instagram.com/estudiofarol",
      "https://www.tiktok.com/@estudiofarol/video/1",
      "https://www.youtube.com/watch?v=abc",
      "https://m.youtube.com/shorts/abc",
      "https://youtu.be/abc",
      "https://www.linkedin.com/in/ana",
      "https://wa.me/5511999990000",
      "https://api.whatsapp.com/send?phone=5511999990000",
      "https://open.spotify.com/track/1",
      "https://x.com/dougbot/status/1",
      "https://twitter.com/dougbot",
      "https://www.waze.com/ul?ll=-23.56,-46.65",
      "https://maps.apple.com/?q=Paulista",
      "https://docs.google.com/document/d/1/edit",
      "https://sheets.google.com/",
      "https://slides.google.com/",
      "https://drive.google.com/file/d/1/view",
      "https://www.notion.so/estudio/Page-1",
      "https://www.figma.com/file/1/x",
      "https://www.facebook.com/estudiofarol",
      "https://m.facebook.com/estudiofarol",
      "https://www.threads.net/@estudiofarol",
      "https://br.pinterest.com/estudiofarol/",
    ];
    for (const url of app) expect([url, linkRoute(url)]).toEqual([url, "app"]);
    const maps = [
      "https://maps.google.com/?q=Caf%C3%A9+Aurora",
      "https://www.google.com/maps/place/Caf%C3%A9+Aurora/@-23.5614,-46.6559,17z",
      "https://www.google.com.br/maps/search/padaria",
      "https://goo.gl/maps/abc123",
      "https://maps.app.goo.gl/abc123",
    ];
    for (const url of maps) expect([url, linkRoute(url)]).toEqual([url, "maps"]);
  });

  test("any other page stays in the in-app browser, and a site's other paths too (google.com, not its /maps)", () => {
    for (const url of [
      "https://dougbot.app/docs",
      "https://www.google.com/search?q=maps",
      "https://goo.gl/abc",
      "https://example.com/instagram.com",
      "https://notinstagram.com/p/1",
      "https://www.google.com/mapsx",
    ])
      expect([url, linkRoute(url)]).toEqual([url, "browser"]);
  });

  test("other schemes go to the system; script, data and file addresses, and words that aren't one, never open", () => {
    expect(linkRoute("mailto:ana@farol.example")).toBe("system");
    expect(linkRoute("tel:+5511999990000")).toBe("system");
    expect(linkRoute("spotify:track:1")).toBe("system");
    for (const url of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/hosts", "not a link", ""])
      expect([url, linkRoute(url)]).toEqual([url, "none"]);
  });

  test("one list, each site once, and iOS may ask about the Google Maps app", () => {
    const keys = APP_LINK_SITES.map((s) => `${s.host}${s.path ?? ""}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(IOS_APP_SCHEMES).toContain("comgooglemaps");
    expect(new Set(IOS_APP_SCHEMES).size).toBe(IOS_APP_SCHEMES.length);
    expect(readFileSync(join(import.meta.dir, "../app.config.ts"), "utf8")).toContain(
      "LSApplicationQueriesSchemes: IOS_APP_SCHEMES",
    );
  });
});

describe("a Google Maps link as the same place in Apple Maps", () => {
  test("a search, a place with its spot, a route and a bare spot", () => {
    const apple = (url: string) => {
      const place = mapsPlace(url);
      return place ? appleMapsUrl(place) : null;
    };
    expect(apple("https://maps.google.com/?q=Caf%C3%A9+Aurora")).toBe("https://maps.apple.com/?q=Caf%C3%A9+Aurora");
    expect(apple("https://www.google.com/maps/place/Caf%C3%A9+Aurora/@-23.5614,-46.6559,17z/data=!3m1!4b1")).toBe(
      "https://maps.apple.com/?q=Caf%C3%A9+Aurora&ll=-23.5614%2C-46.6559",
    );
    expect(apple("https://www.google.com/maps/search/?api=1&query=Av+Paulista+1000")).toBe(
      "https://maps.apple.com/?q=Av+Paulista+1000",
    );
    expect(apple("https://www.google.com/maps/dir/?api=1&destination=-23.56,-46.65")).toBe(
      "https://maps.apple.com/?daddr=-23.56%2C-46.65",
    );
    expect(apple("https://www.google.com/maps/dir/Casa/Escrit%C3%B3rio/@-23.5,-46.6,12z")).toBe(
      "https://maps.apple.com/?ll=-23.5%2C-46.6&saddr=Casa&daddr=Escrit%C3%B3rio",
    );
    expect(apple("https://www.google.com/maps/@-23.5614,-46.6559,15z")).toBe(
      "https://maps.apple.com/?ll=-23.5614%2C-46.6559",
    );
    // A short link says nothing until it is followed; the bare home page says nothing at all.
    expect(mapsPlace("https://maps.app.goo.gl/abc123")).toBeNull();
    expect(mapsPlace("https://www.google.com/maps")).toBeNull();
    expect(isShortMapsLink("https://maps.app.goo.gl/abc123")).toBe(true);
    expect(isShortMapsLink("https://goo.gl/maps/abc123")).toBe(true);
    expect(isShortMapsLink("https://www.google.com/maps/place/X")).toBe(false);
  });

  test("the Google Maps app takes the same web link by its own scheme", () => {
    expect(googleMapsAppUrl("https://www.google.com/maps/place/Caf%C3%A9+Aurora/@-23.56,-46.65,17z")).toBe(
      "comgooglemapsurl://www.google.com/maps/place/Caf%C3%A9+Aurora/@-23.56,-46.65,17z",
    );
  });
});

describe("opening a link", () => {
  test("an app's link goes to the system, a page to the in-app browser, a script nowhere", async () => {
    const { sys, calls } = fakeSystem("ios");
    await openLinkWith("https://www.instagram.com/p/C123/", sys);
    await openLinkWith("https://dougbot.app/docs", sys);
    await openLinkWith("javascript:alert(1)", sys);
    expect(calls).toEqual(["open https://www.instagram.com/p/C123/", "browser https://dougbot.app/docs"]);
  });

  test("Google Maps on an iPhone: its app when installed, else the same place in Apple Maps", async () => {
    const place = "https://www.google.com/maps/place/Caf%C3%A9+Aurora/@-23.5614,-46.6559,17z";
    const installed = fakeSystem("ios", true);
    await openLinkWith(place, installed.sys);
    expect(installed.calls).toEqual([
      "can comgooglemaps://",
      "open comgooglemapsurl://www.google.com/maps/place/Caf%C3%A9+Aurora/@-23.5614,-46.6559,17z",
    ]);
    const without = fakeSystem("ios");
    await openLinkWith(place, without.sys);
    expect(without.calls.at(-1)).toBe("open https://maps.apple.com/?q=Caf%C3%A9+Aurora&ll=-23.5614%2C-46.6559");
  });

  test("a short Maps link: the app's own universal link, else followed to its place in Apple Maps", async () => {
    const installed = fakeSystem("ios", true);
    await openLinkWith("https://maps.app.goo.gl/abc123", installed.sys);
    expect(installed.calls.at(-1)).toBe("open https://maps.app.goo.gl/abc123");
    const followed = fakeSystem("ios", false, "https://www.google.com/maps/place/Padaria+Sol/@-23.5,-46.6,17z");
    await openLinkWith("https://maps.app.goo.gl/abc123", followed.sys);
    expect(followed.calls).toEqual([
      "can comgooglemaps://",
      "follow https://maps.app.goo.gl/abc123",
      "open https://maps.apple.com/?q=Padaria+Sol&ll=-23.5%2C-46.6",
    ]);
    // Nowhere to follow it: the link itself (Safari takes it).
    const lost = fakeSystem("ios");
    await openLinkWith("https://maps.app.goo.gl/abc123", lost.sys);
    expect(lost.calls.at(-1)).toBe("open https://maps.app.goo.gl/abc123");
  });

  test("on Android a Maps link goes to the system, whose Maps app takes it", async () => {
    const { sys, calls } = fakeSystem("android");
    await openLinkWith("https://maps.app.goo.gl/abc123", sys);
    expect(calls).toEqual(["open https://maps.app.goo.gl/abc123"]);
  });

  test("a page the in-app browser can't open goes to the system", async () => {
    const calls: string[] = [];
    await openLinkWith("https://dougbot.app/docs", {
      os: "ios",
      openURL: async (url) => void calls.push(`open ${url}`),
      canOpenURL: async () => false,
      openBrowser: async () => {
        throw new Error("no browser");
      },
      follow: async () => null,
    });
    expect(calls).toEqual(["open https://dougbot.app/docs"]);
  });
});

describe("every link tap goes through the one helper", () => {
  test("messages, link pills, answers, the proof line, blocks, the portal, the trail, tasks, reviews and the Vault", () => {
    for (const file of [
      "features/chat/MessageSpans.tsx",
      "features/chat/LinkPillText.tsx",
      "features/chat/Answers.tsx",
      "features/chat/ProofLine.tsx",
      "features/blocks/SpecBlock.tsx",
      "features/portal/PostPanel.tsx",
      "features/portal/CardScreen.tsx",
      "features/browser/TrailCard.tsx",
      "features/issues/IssueScreen.tsx",
      "features/review/ReviewNotes.tsx",
      "features/review/ReviewScreen.tsx",
      "features/review/DesignReview.tsx",
      "features/vault/VaultSheet.tsx",
    ])
      expect([file, src(file).includes('import { openLink } from "@/lib/open-link";')]).toEqual([file, true]);
    // The two old openers are gone: no second way to open a delivered link.
    expect(src("features/ai/parts.tsx")).not.toContain("export function openPage");
    expect(src("features/portal/PostPanel.tsx")).not.toContain("export const openLink");
  });
});
