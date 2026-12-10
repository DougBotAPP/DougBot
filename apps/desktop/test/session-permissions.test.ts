import { afterEach, describe, expect, test } from "bun:test";
import { provideApi } from "../electron/main/api";
import { displayMediaAnswer, hardenSession } from "../electron/main/protocol";

type Handler = (...args: unknown[]) => void;

/** A session that keeps the handlers hardenSession gives it. */
function fakeSession() {
  const got: { request?: Handler; check?: (...args: unknown[]) => boolean; display?: Handler; options?: unknown } = {};
  const session = {
    webRequest: { onHeadersReceived: () => {} },
    setPermissionRequestHandler: (h: Handler) => {
      got.request = h;
    },
    setPermissionCheckHandler: (h: (...args: unknown[]) => boolean) => {
      got.check = h;
    },
    setDisplayMediaRequestHandler: (h: Handler, options: unknown) => {
      got.display = h;
      got.options = options;
    },
  };
  return { session: session as unknown as import("electron").Session, got };
}

const SERVER = "https://app.example";
const isServerPage = (url: string) => {
  try {
    return new URL(url).origin === SERVER;
  } catch {
    return false;
  }
};

afterEach(() => provideApi(null));

describe("what a server's page may use in the desktop app", () => {
  test("the clipboard's read (Colar), the screen's recording and the microphone: the server's pages only", () => {
    const { session, got } = fakeSession();
    hardenSession(isServerPage, session);
    for (const permission of ["clipboard-read", "clipboard-sanitized-write", "display-capture", "media"]) {
      expect({ permission, server: got.check?.(null, permission, SERVER) }).toEqual({ permission, server: true });
      expect({ permission, other: got.check?.(null, permission, "https://evil.example") }).toEqual({
        permission,
        other: false,
      });
    }
    for (const permission of ["geolocation", "midi", "hid", "serial", "usb", "openExternal"]) {
      expect({ permission, server: got.check?.(null, permission, SERVER) }).toEqual({ permission, server: false });
    }
    const asked: boolean[] = [];
    got.request?.({ getURL: () => `${SERVER}/org/x` }, "clipboard-read", (ok: boolean) => asked.push(ok));
    got.request?.({ getURL: () => "https://evil.example/" }, "clipboard-read", (ok: boolean) => asked.push(ok));
    expect(asked).toEqual([true, false]);
  });

  test("a screen recording: the system's picker first, else the main screen; nothing for another page", async () => {
    const { session, got } = fakeSession();
    hardenSession(isServerPage, session);
    expect(got.options).toEqual({ useSystemPicker: true });
    const screen = { id: "screen:1", name: "Screen 1" };
    provideApi({
      desktopCapturer: { getSources: async () => [screen] },
    } as unknown as Partial<typeof import("electron")>);
    const answers: unknown[] = [];
    const ask = (origin: string, video = true) =>
      new Promise<void>((done) => {
        got.display?.({ videoRequested: video, audioRequested: true, securityOrigin: origin }, (answer: unknown) => {
          answers.push(answer);
          done();
        });
      });
    await ask(SERVER);
    await ask("https://evil.example");
    await ask(SERVER, false);
    expect(answers[0]).toEqual(displayMediaAnswer(screen, true, process.platform));
    expect(answers.slice(1)).toEqual([{}, {}]);
  });

  test("the screen's sound goes only on Windows (macOS refuses Electron's loopback)", () => {
    expect(displayMediaAnswer("s", true, "win32")).toEqual({ video: "s", audio: "loopback" });
    expect(displayMediaAnswer("s", true, "darwin")).toEqual({ video: "s" });
    expect(displayMediaAnswer("s", false, "win32")).toEqual({ video: "s" });
  });
});
