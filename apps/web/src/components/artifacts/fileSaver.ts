/** Saves a URL as a file (an `<a download>` click). Swappable for tests. */
export const fileSaver = {
  save(url: string, name: string) {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  },
};

/** Between two files saved one after the other: browsers drop downloads fired at once from one click. */
export const SAVE_GAP_MS = 400;

/** Saves several files in order, with `SAVE_GAP_MS` between one and the next (none after the last). */
export async function saveSpaced<T>(files: readonly T[], save: (file: T, index: number) => void | Promise<void>) {
  for (const [i, file] of files.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, SAVE_GAP_MS));
    await save(file, i);
  }
}
