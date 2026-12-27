import "i18next";

// Static translation keys are verified against `@dougbot/i18n` in `packages/i18n/test/web-keys.test.ts`
// rather than expanding the full `typeof en` key union in TypeScript.
declare module "i18next" {
  interface CustomTypeOptions {
    returnNull: false;
  }
}
