/** Shell scripts imported as text (`with { type: "text" }`), like the installer `app.ts` serves. */
declare module "*.sh" {
  const text: string;
  export default text;
}

/** The compose file, served as text next to the installer. */
declare module "*.yml" {
  const text: string;
  export default text;
}

/** The apps' libraries, sent to their pages as the packages ship them (`apps-site/libs.ts`), never run here. */
declare module "*/three.module.js" {
  const text: string;
  export default text;
}
declare module "*/three.core.js" {
  const text: string;
  export default text;
}
declare module "*/chart.umd.min.js" {
  const text: string;
  export default text;
}
