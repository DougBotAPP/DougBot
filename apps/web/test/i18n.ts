import { resources } from "@dougbot/i18n";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { DEFAULT_LOCALE, i18nOptions, type LocaleCode } from "../src/i18n";

/** An instance with every language loaded at once (tests). */
export function createI18n(lng: LocaleCode = DEFAULT_LOCALE) {
  const instance = i18n.createInstance();
  void instance.use(initReactI18next).init({ ...i18nOptions(lng), resources });
  return instance;
}
