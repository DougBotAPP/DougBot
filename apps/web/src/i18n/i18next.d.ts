import type { en } from "@dougbot/i18n";
import type { ParseKeys, TOptions } from "i18next";
import type { TransProps } from "react-i18next/TransWithoutContext";

// Makes `t("shell.approvals")` type-checked against the English source.
declare module "i18next" {
  interface CustomTypeOptions {
    resources: { translation: typeof en };
  }
}

// Resolve the app's single namespace once. Inferring every namespace and prefix
// at each <Trans> can exhaust TypeScript's instantiation budget on the full catalog.
declare module "react-i18next/TransWithoutContext" {
  interface TransLegacy {
    // biome-ignore lint/style/useShorthandFunctionType: interface merging keeps the library overloads.
    <Key extends ParseKeys>(
      props: TransProps<Key, "translation", undefined, undefined, Pick<TOptions, "interpolation">>,
    ): React.ReactElement;
  }
}
