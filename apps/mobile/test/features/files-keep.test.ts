import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { downloadProblem, type KeepDeps, keepOnPhone, problemDetail } from "../../src/features/files/keep";
import { safeFileName } from "../../src/features/files/logic";
import { featureKeysEn } from "../../src/features/i18n/keys.en";
import { featureKeysPtBR } from "../../src/features/i18n/keys.pt-BR";

/** Every way Baixar can end: saved, the share sheet, or an error with its reason. Never nothing. */

const phone = (over: Partial<KeepDeps>) => {
  const calls: string[] = [];
  const deps: KeepDeps = {
    canSave: () => true,
    save: async () => true,
    share: async () => {
      calls.push("sheet");
    },
    onSheet: (refused) => calls.push(refused ? "refused" : "asked"),
    asksWhere: false,
    ...over,
  };
  return { deps, calls };
};

describe("keeping a file on the phone", () => {
  test("saved: no sheet", async () => {
    const { deps, calls } = phone({});
    expect(await keepOnPhone(deps)).toBe("saved");
    expect(calls).toEqual([]);
  });

  test("Downloads refusing the file opens the share sheet, and says why it is open", async () => {
    const refuses = phone({
      save: async () => {
        throw new Error("Failed to build unique file: /storage/emulated/0/Download/01.png");
      },
    });
    expect(await keepOnPhone(refuses.deps)).toBe("shared");
    expect(refuses.calls).toEqual(["refused", "sheet"]);
    const says = phone({ save: async () => false });
    expect(await keepOnPhone(says.deps)).toBe("shared");
    expect(says.calls).toEqual(["refused", "sheet"]);
  });

  test("a phone that can't save by itself goes to the sheet, never asked to save", async () => {
    const old = phone({
      canSave: () => false,
      save: async () => {
        throw new Error("asked");
      },
    });
    expect(await keepOnPhone(old.deps)).toBe("shared");
    expect(old.calls).toEqual(["asked", "sheet"]);
  });

  test("closing iOS's own save screen is the person's choice", async () => {
    const { deps, calls } = phone({ asksWhere: true, save: async () => false });
    expect(await keepOnPhone(deps)).toBe("canceled");
    expect(calls).toEqual([]);
  });

  test("no sheet either: an error, not silence", async () => {
    const { deps } = phone({
      save: async () => false,
      share: async () => {
        throw new Error("sharing unavailable");
      },
    });
    await expect(keepOnPhone(deps)).rejects.toThrow("sharing unavailable");
  });
});

test("the reason of a failed download, from the words each phone uses", () => {
  const of = (message: string) => downloadProblem(new Error(message));
  expect(of("Unable to download a file: response has status: 500")).toBe("server");
  expect(of("Unable to download a file: server returned HTTP 502")).toBe("server");
  expect(of("Unable to download a file: response has status: 401")).toBe("signIn");
  expect(of("Unable to download a file: response has status: 404")).toBe("gone");
  expect(of("Unable to download a file: response has status: 504")).toBe("slow");
  expect(of("timeout")).toBe("slow");
  expect(of("The request timed out.")).toBe("slow");
  expect(of("failed to connect to example.com/10.0.0.1 (port 443) after 10000ms: timeout")).toBe("slow");
  expect(of('Unable to resolve host "example.com": No address associated with hostname')).toBe("offline");
  expect(of("unexpected end of stream")).toBe("offline");
  expect(of("The Internet connection appears to be offline.")).toBe("offline");
  expect(of("write failed: ENOSPC (No space left on device)")).toBe("space");
  expect(of("Another share request is being processed now.")).toBe("sheetOpen");
  expect(of("missing download url")).toBe("unknown");
  expect(downloadProblem(Object.assign(new Error("Not found"), { status: 404 }))).toBe("gone");
  expect(downloadProblem("odd")).toBe("unknown");
  for (const words of [featureKeysEn, featureKeysPtBR])
    expect(Object.keys(words.files.downloadProblem)).toHaveLength(8);
});

test("what the phone said is read past the native call's wrapping, with no address", () => {
  const wrapped = (cause: string) =>
    new Error(`Call to function 'FileSystem.downloadFileAsync' has been rejected.\n→ Caused by: ${cause}`);
  expect(downloadProblem(wrapped("java.net.ProtocolException: unexpected end of stream"))).toBe("offline");
  expect(downloadProblem(wrapped("Unable to download a file: response has status: 503"))).toBe("server");
  expect(problemDetail(wrapped("java.lang.IllegalStateException: Odd file at file:///data/x.png here"))).toBe(
    "Odd file at here",
  );
  expect(problemDetail(new Error("a".repeat(300)))).toHaveLength(100);
});

test("a long name is never cut through an emoji", () => {
  const name = safeFileName(`${"a".repeat(115)}\u{1F680}\u{1F680}.png`);
  expect(name.isWellFormed()).toBe(true);
  expect(name.endsWith(".png")).toBe(true);
});

test("one way to keep a file: no screen saves to the phone by itself", () => {
  const features = join(import.meta.dir, "../../src/features");
  const users = readdirSync(features, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && readFileSync(join(features, f), "utf8").includes("saveToDevice("))
    .sort();
  expect(users).toEqual(["files/saving.ts"]);
});

test("Android share sheet releases busy state and saveToPhotos matches video vs photo permission", () => {
  const source = readFileSync(join(import.meta.dir, "../../src/features/files/source.ts"), "utf8");
  const actions = readFileSync(join(import.meta.dir, "../../src/features/files/actions.ts"), "utf8");
  const shareScreen = readFileSync(join(import.meta.dir, "../../src/features/share/ShareScreen.tsx"), "utf8");
  expect(source).toMatch(/export async function shareFile\([^)]*onSheet\?: \(\) => void/);
  expect(actions).toContain("shareFile(api, orgId, detail, () => setBusy(null))");
  expect(source).toContain(
    'MediaLibrary.requestPermissionsAsync(true, [fileInfo(a).view === "video" ? "video" : "photo"])',
  );
  expect(shareScreen).toContain("clearTimeout(navTimer.current)");
  expect(shareScreen).toContain("if (!left.current) router.replace(chatHref(channelId));");
});
