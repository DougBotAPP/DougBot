/** Also used by the router before the DEV page and its queries load. */
const DEV_VIEWS = ["code", "split", "result"] as const;
export type DevView = (typeof DEV_VIEWS)[number];
export const devViewOf = (v: unknown) => DEV_VIEWS.find((x) => x === v);
