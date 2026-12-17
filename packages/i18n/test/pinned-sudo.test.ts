import { expect, test } from "bun:test";
import { serverText } from "../src";
import { HELP } from "../src/help";
import { LOCALE_CODES } from "../src/locale";

// A server held on a version keeps `.env` as root's (the installer writes it): the command to take the pin out answers
// "permission denied" without it, so the words beside the command say so in every language.
test("the pinned-version command says it may need sudo", () => {
  for (const locale of LOCALE_CODES) {
    const words = serverText(locale, "serverOutdated.runPinned");
    expect({ locale, sudo: /`sudo( -i)?`/.test(words) && words.includes("permission denied") }).toEqual({
      locale,
      sudo: true,
    });
  }
});

// An install made as the administrator keeps `.env` to root, held on a version or not: the plain command answers
// "permission denied" too, and so does the guide's "Upgrades", where "Full guide" leads.
test("every command that updates a server says it may need sudo", () => {
  for (const locale of LOCALE_CODES) {
    const words = serverText(locale, "serverOutdated.run");
    expect({ locale, sudo: /`sudo( -i)?`/.test(words) && words.includes("permission denied") }).toEqual({
      locale,
      sudo: true,
    });
  }
});

test("the install page's Upgrades says it too, in every language", () => {
  for (const locale of LOCALE_CODES) {
    const upgrades = HELP[locale]["install-on-a-server"]?.sections.find((s) => s.id === "upgrades");
    const words = upgrades?.blocks.filter((block) => typeof block === "string").join(" ") ?? "";
    expect({ locale, sudo: /`sudo( -i)?`/.test(words) && words.includes("permission denied") }).toEqual({
      locale,
      sudo: true,
    });
  }
});
