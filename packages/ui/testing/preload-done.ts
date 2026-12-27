/** Last `bun test` preload: detaches the DOM again when `preload.ts` attached it (see `dom.ts`). */
const state = (globalThis as { __agentesDom?: { attached?: boolean } }).__agentesDom;
if (state?.attached) {
  const { detachDom } = await import("./dom");
  detachDom();
}

export {};
