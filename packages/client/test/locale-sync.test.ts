import { expect, test } from "bun:test";
import { isAppLocale, LOCALE_CODES } from "@dougbot/i18n/locale";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { localeSync } from "../src/lib/locale-sync";

// 1819aba020. Only a value with a pending marker constitutes a local choice.
test("locale precedence and replay converge for every supported language", () => {
  const storedOptions = [null, "auto", ...LOCALE_CODES] as const;
  exhaust(
    product(storedOptions, [false, true], LOCALE_CODES, [null, "invalid", ...LOCALE_CODES], [undefined, false, true]),
    ([stored, pending, detected, locale, localeAuto]) => {
      const state = { stored, pending };
      const result = localeSync({ state, detected, server: { locale, localeAuto } });
      const remote = localeAuto === false && isAppLocale(locale) ? locale : null;
      const choice = pending && stored ? stored : (remote ?? stored ?? "auto");
      const use = choice === "auto" ? detected : choice;
      expect([result.use, result.store]).toEqual([use, choice]);
      const expected =
        choice === "auto"
          ? locale !== detected || localeAuto === false
            ? { locale: detected, auto: true }
            : undefined
          : remote && !(pending && stored)
            ? undefined
            : { locale: choice, auto: false };
      expect(result.patch).toEqual(expected);
      const acknowledged = result.patch
        ? { locale: result.patch.locale, localeAuto: result.patch.auto }
        : { locale, localeAuto };
      expect(localeSync({ state: { stored: choice, pending: false }, detected, server: acknowledged })).toEqual({
        use,
        store: choice,
      });
    },
  );
});

test("failed sign-in writes survive restarts, while automatic detection stays local", async () => {
  const { localePreferences } = await import("../src/lib/locale-sync");
  const data = new Map<string, string>();
  const open = () =>
    localePreferences(
      "locale",
      "flag",
      (k) => data.get(k) ?? null,
      (k, v) => {
        if (v === null) data.delete(k);
        else data.set(k, v);
      },
    );
  for (const choice of [...LOCALE_CODES, "auto"] as const) {
    const server = { locale: choice === "de" ? "fr" : "de", localeAuto: false };
    const detected = "es";
    const use = choice === "auto" ? detected : choice;
    const attempts: unknown[] = [];
    open().pick(choice, use);
    expect(
      open().sync(server, detected, async (patch) => {
        attempts.push(patch);
        throw Error("offline");
      }),
    ).toBe(use);
    await Promise.resolve();
    expect(open().read()).toEqual({ stored: choice, pending: true });
    expect(
      open().sync(server, detected, async (patch) => {
        attempts.push(patch);
      }),
    ).toBe(use);
    await Promise.resolve();
    expect(open().read()).toEqual({ stored: choice, pending: false });
    expect(attempts).toEqual(Array(2).fill({ locale: use, auto: choice === "auto" }));
  }
  data.clear();
  open().sync({ locale: "en", localeAuto: true }, "fr", async () => {
    throw Error("offline");
  });
  expect(open().read()).toEqual({ stored: "auto", pending: false });
});

test("a synchronous callback can replace a pending pick without starting a second write", async () => {
  const { localePreferences } = await import("../src/lib/locale-sync");
  const values = new Map<string, string | null>();
  const prefs = localePreferences(
    "language",
    "pending",
    (k) => values.get(k) ?? null,
    (k, v) => values.set(k, v),
  );
  for (const final of LOCALE_CODES) {
    const first = Promise.withResolvers<void>();
    const calls: string[] = [];
    const submit = async ({ locale }: { locale: string }) => {
      calls.push(locale);
      if (calls.length > 1) return;
      prefs.pick("fr", "fr", submit);
      prefs.pick(final, final, submit);
      await first.promise;
    };
    prefs.pick("en", "en", submit);
    expect(calls).toEqual(["en"]);
    expect(prefs.read()).toEqual({ stored: final, pending: true });
    first.resolve();
    await Bun.sleep(0);
    expect(calls).toEqual(["en", final]);
    expect(prefs.read()).toEqual({ stored: final, pending: false });
  }
});
