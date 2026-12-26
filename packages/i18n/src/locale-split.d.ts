declare module "*.json?boot" {
  const strings: import("./plurals").LocaleStrings;
  export const __split: true | undefined;
  export default strings;
}

declare module "*.json?rest" {
  const strings: import("./plurals").LocaleStrings;
  export const __split: true | undefined;
  export default strings;
}
