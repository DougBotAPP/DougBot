import { expect, test } from "bun:test";
import { serverText } from "../src";
import { LOCALE_CODES } from "../src/locale";

// A server held on a version keeps `.env` as root's (the installer writes it): the command to take the pin out answers
// "permission denied" without it, so the words beside the command say so in every language.
test("the pinned-version command says it may need sudo", () => {
  for (const locale of LOCALE_CODES) {
    const words = serverText(locale, "serverOutdated.runPinned");
    expect({ locale, sudo: words.includes("`sudo`") && words.includes("permission denied") }).toEqual({
      locale,
      sudo: true,
    });
  }
});
