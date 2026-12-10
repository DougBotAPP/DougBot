import { describe, expect, test } from "bun:test";
import {
  DOWNLOAD_TOKEN,
  DOWNLOADS_KEPT,
  downloadPath,
  downloadToastScript,
  keepDownload,
} from "../../electron/main/downloads";
import { type Caller, checked, thisMac } from "../../electron/main/main-window";

const OWN = "https://team.example";

describe("a finished download is said where the person looks", () => {
  test("the page gets a token for the file, never its path, and the token finds it again", () => {
    const token = keepDownload("C:\\Users\\ana\\Downloads\\foto (1).png");
    expect(token).toMatch(DOWNLOAD_TOKEN);
    expect(downloadPath(token)).toBe("C:\\Users\\ana\\Downloads\\foto (1).png");
    expect(downloadPath("00000000-0000-0000-0000-000000000000")).toBeNull();
  });

  test("only the last downloads are kept", () => {
    const first = keepDownload("/d/first.png");
    for (let n = 0; n < DOWNLOADS_KEPT; n += 1) keepDownload(`/d/${n}.png`);
    expect(downloadPath(first)).toBeNull();
  });

  test("the page's toast is a fixed name with quoted words: a file's name can't make it run anything", () => {
    const script = downloadToastScript("t", `a");alert(1);("`, "Downloads");
    expect(script).toBe(`window.__agentesDownloaded?.("t","a\\");alert(1);(\\"","Downloads") === true`);
  });

  test("Show in folder: the page names a token, and anything else is refused before it reaches the app", () => {
    const token = keepDownload("/d/x.png");
    expect(checked({ kind: "revealDownload", id: token, path: "/etc/passwd" })).toEqual({
      kind: "revealDownload",
      id: token,
    });
    expect(() => checked({ kind: "revealDownload", id: "/etc/passwd" })).toThrow("bad download");
    expect(() => checked({ kind: "revealDownload" })).toThrow("bad download");
  });

  test("Show in folder reaches the app's own action with the token", async () => {
    const calls: unknown[] = [];
    const env = {
      servers: () => [OWN],
      isHere: () => false,
      answersWithin: async () => true,
      servedHere: async () => false,
      loopback: () => null,
      relay: () => true,
      ask: async () => true,
      now: () => 1,
      actions: { revealDownload: async (token: string) => void calls.push(token) },
    } as unknown as Parameters<typeof thisMac>[2];
    const caller: Caller = { label: "main:3", url: `${OWN}/org/o-1`, mainFrame: true, id: 3 };
    const token = keepDownload("/d/y.png");
    await thisMac(caller, { kind: "revealDownload", id: token }, env);
    expect(calls).toEqual([token]);
  });
});
