import { afterEach, expect, test } from "bun:test";
import { provideApi } from "../../electron/main/api";
import { reviewSite } from "../../electron/main/pointer-site";

afterEach(() => provideApi(null));

test("native confirmation opens exactly the displayed HTTPS address, only for a current request", async () => {
  const opened: string[] = [];
  const prompts: string[] = [];
  let response = 0;
  let active = true;
  provideApi({
    dialog: {
      showMessageBox: async ({ detail, cancelId, defaultId }: Electron.MessageBoxOptions) => {
        expect(cancelId).toBe(0);
        expect(defaultId).toBe(0);
        prompts.push(detail ?? "");
        return { response, checkboxChecked: false };
      },
    } as Electron.Dialog,
    shell: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
    } as Electron.Shell,
  });
  const review = (words: string) => reviewSite(words, true, () => active);
  expect(await review("open javascript:alert(1)")).toBe(false);
  expect(prompts).toEqual([]);
  expect(await review("abra google.com")).toBe(false);
  response = 1;
  const stale = review("abra youtube.com");
  active = false;
  expect(await stale).toBe(false);
  expect(opened).toEqual([]);
  active = true;
  expect(await review("abra o GitHub")).toBe(true);
  expect(opened).toEqual(["https://github.com/"]);
  expect(prompts.at(-1)).toBe(opened[0]);
});
