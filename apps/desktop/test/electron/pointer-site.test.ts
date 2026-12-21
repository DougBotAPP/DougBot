import { afterEach, expect, test } from "bun:test";
import { provideApi } from "../../electron/main/api";
import { reviewSite, suggestedLocalSite } from "../../electron/main/pointer-site";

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

test("only a current native approval opens the displayed bundle, and missing apps fail", async () => {
  const opened: string[] = [];
  let active = true;
  let response = 0;
  let prompts = 0;
  provideApi({
    dialog: {
      showMessageBox: async (options: Electron.MessageBoxOptions) => {
        prompts++;
        expect(options.defaultId).toBe(0);
        expect(options.cancelId).toBe(0);
        expect(options.message).toContain("application");
        expect(options.detail).toBe("/Applications/Google Chrome.app");
        return { response, checkboxChecked: false };
      },
    } as Electron.Dialog,
    shell: {
      openPath: async (path: string) => {
        opened.push(path);
        return opened.length === 1 ? "app missing" : "";
      },
    } as Electron.Shell,
  });
  const review = () => reviewSite("Open Chrome", false, () => active);
  expect(await reviewSite("Open /tmp/Chrome.app", false, () => active)).toBe(false);
  expect(prompts).toBe(0);
  expect(await review()).toBe(false);
  response = 1;
  const stale = review();
  const concurrent = review();
  active = false;
  expect(await stale).toBe(false);
  expect(await concurrent).toBe(false);
  expect(prompts).toBe(2);
  expect(opened).toEqual([]);
  active = true;
  expect(await review()).toBe(false);
  expect(await review()).toBe(true);
  expect(opened).toEqual(["/Applications/Google Chrome.app", "/Applications/Google Chrome.app"]);
});

test("only on-device speech can launch a built-in app or favorite without a prompt", async () => {
  const { openLocalDestination } = await import("../../electron/main/pointer-site");
  const targets: string[] = [];
  const prompts: string[] = [];
  provideApi({
    shell: {
      openPath: async (path: string) => {
        targets.push(path);
        return "";
      },
      openExternal: async (url: string) => {
        targets.push(url);
      },
    } as Electron.Shell,
    dialog: {
      showMessageBox: async (options: Electron.MessageBoxOptions) => {
        prompts.push(options.detail ?? "");
        return { response: 0, checkboxChecked: false };
      },
    } as Electron.Dialog,
  });
  await openLocalDestination("Abra o Mail", true, () => false);
  await openLocalDestination("Abra o Calendário", true, () => true);
  await openLocalDestination("Abra o YouTube", true, () => true);
  await openLocalDestination("Abra example.org", true, () => true);
  await openLocalDestination("Abra o Mail. Não, abra o Calendário.", true, () => true);
  expect(targets).toEqual(["/System/Applications/Calendar.app", "https://youtube.com/"]);
  expect(prompts).toEqual(["https://example.org/"]);
});

test("a single local request for Downloads uses the Mac folder and never a spoken path", async () => {
  const { openLocalDestination } = await import("../../electron/main/pointer-site");
  const opened: string[] = [];
  provideApi({
    app: { getPath: (name: string) => `/fixed/${name}` } as Electron.App,
    shell: {
      openPath: async (path: string) => {
        opened.push(path);
        return "";
      },
    } as Electron.Shell,
  });
  for (const command of [
    "abra a pasta de downloads",
    "Abra Downloads e apague tudo",
    "abra /tmp/Downloads",
    "não abra Downloads",
  ])
    await openLocalDestination(command, true, () => true);
  expect(opened).toEqual(["/fixed/downloads"]);
});

test("misheard wake words can only suggest an explicit favorite for confirmation", () => {
  expect(suggestedLocalSite("Dad, abre para mim o YouTube.")).toBe("Abra YouTube");
  for (const phrase of [
    "Não abra o YouTube",
    "Não, abre o YouTube",
    "Abriu o YouTube?",
    "Abra o YouTube e clique",
    "Abriu example.org",
    "Dad, abre para mim o YouTube.com",
  ])
    expect(suggestedLocalSite(phrase)).toBeUndefined();
});
