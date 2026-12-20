import { afterEach, describe, expect, test } from "bun:test";
import { COMPUTER_USE_STOP_PROTOCOL as WIRE } from "@dougbot/adapters/machine-protocol";
import { provideApi } from "../../electron/main/api";
import {
  COMPUTER_USE_STOP_PROTOCOL,
  computerUseItems,
  RunnerAsks,
  rowsOf,
  sameRows,
  speaksComputerUse,
  stopChoiceOf,
  stopHomes,
} from "../../electron/main/computer-use";
import { stopWithRetry } from "../../electron/main/personal-stop";
import { menuTemplate, resetTray, setActions, setComputerUse } from "../../electron/main/tray";

afterEach(() => {
  provideApi(null);
  resetTray();
});

describe("personal control stop receipts", () => {
  test("every home is asked immediately, even when one never responds", async () => {
    const sent: string[] = [];
    const slow = new RunnerAsks((line) => sent.push(JSON.parse(line).type), 20);
    const ready = new RunnerAsks((line) => {
      const request = JSON.parse(line);
      sent.push(request.type);
      ready.take(JSON.stringify({ type: "reply", id: request.id, ok: true, data: { stopped: true } }));
    });
    const pending = stopHomes([slow, ready]);
    expect(sent).toEqual(["desktop.stop", "desktop.stop"]);
    expect(await pending).toBe("unconfirmed");
    expect(await stopHomes([ready, null])).toBe("unconfirmed");
    expect(await stopHomes([ready, { ask: async () => ({ stopped: "true" }) }])).toBe("unconfirmed");
    expect(await stopHomes([{ ask: async () => ({ stopped: false }) }, ready])).toBe("paused");
    expect(await stopHomes([{ ask: async () => ({ stopped: false }) }])).toBe("idle");
    expect(await stopHomes([])).toBe("idle");
  });

  test("a failed request retries only on explicit choice and a late failure cannot undo the next receipt", async () => {
    const choices = [0, 1];
    const prompts: string[] = [];
    provideApi({
      dialog: {
        showMessageBox: async ({ message }: Electron.MessageBoxOptions) => {
          prompts.push(message);
          return { response: choices.shift() ?? 1 };
        },
      } as unknown as Electron.Dialog,
    });
    let attempts = 0;
    await stopWithRetry("personal", async () => {
      attempts++;
      return "unconfirmed";
    });
    expect(attempts).toBe(2);
    expect(prompts).toHaveLength(2);
    const late = Promise.withResolvers<"unconfirmed">();
    const old = stopWithRetry("personal", () => late.promise);
    await stopWithRetry("personal", async () => "idle");
    late.resolve("unconfirmed");
    await old;
    expect(prompts).toHaveLength(2);
  });
});

describe("the tray's Stop on Computer Use", () => {
  test("the app's protocol number is the wire's", () => {
    expect(COMPUTER_USE_STOP_PROTOCOL).toBe(WIRE);
  });

  test("an older runner is never asked", () => {
    expect(speaksComputerUse({ type: "hello", protocol: 79 })).toBe(false);
    expect(speaksComputerUse({ type: "hello", protocol: 80 })).toBe(true);
    expect(speaksComputerUse(null)).toBe(false);
  });

  test("a runner's list is read defensively", () => {
    const rows = rowsOf("abc123", {
      agents: [
        { agentId: "a-1", agentName: "Ada", using: ["browser", "computer"] },
        { agentId: "bad id!", using: ["computer"] },
        { agentId: "a-2", using: ["telepathy"] },
        { agentId: "a-3", using: ["computer"] },
      ],
    });
    expect(rows).toEqual([
      { homeId: "abc123", agentId: "a-1", agentName: "Ada", using: ["browser", "computer"] },
      { homeId: "abc123", agentId: "a-3", using: ["computer"] },
    ]);
    expect(rowsOf("abc123", null)).toEqual([]);
    expect(rowsOf("abc123", { agents: "x" })).toEqual([]);
  });

  test("one Stop per agent, its choice read back, nothing for anything else", () => {
    const chosen: string[] = [];
    const say = (k: string) => (k === "trayStopUse" ? "Parar {agent} de usar este computador" : "um agente");
    const items = computerUseItems(
      [
        { homeId: "abc123", agentId: "a-1", agentName: "Ada", using: ["computer"] },
        { homeId: "abc123", agentId: "a-3", using: ["browser"] },
      ],
      say,
      (id) => chosen.push(id),
    );
    expect(items[0]?.type).toBe("separator");
    expect(items.slice(1).map((i) => i.label)).toEqual([
      "Parar Ada de usar este computador",
      "Parar um agente de usar este computador",
    ]);
    const click = (item: { click?: unknown } | undefined) => (item?.click as (() => void) | undefined)?.();
    click(items[1]);
    expect(chosen).toEqual(["cu:abc123:a-1"]);
    expect(stopChoiceOf("cu:abc123:a-1")).toEqual({ homeId: "abc123", agentId: "a-1" });
    expect(stopChoiceOf("cu:ABC/..:a-1")).toBeNull();
    expect(stopChoiceOf("app:quit")).toBeNull();
    expect(computerUseItems([], say, () => {})).toEqual([]);
  });

  test("same agents and uses: the menu isn't rebuilt", () => {
    const a = [{ homeId: "h", agentId: "a", using: ["computer" as const] }];
    expect(sameRows(a, [{ homeId: "h", agentId: "a", using: ["computer"] }])).toBe(true);
    expect(sameRows(a, [{ homeId: "h", agentId: "a", using: ["browser"] }])).toBe(false);
    expect(sameRows(a, [])).toBe(false);
  });

  test("the tray's menu lists the Stops after the pause, only while agents work here", () => {
    const chosen: string[] = [];
    setActions({ choose: (id) => chosen.push(id), clicked: () => {} });
    setComputerUse([{ homeId: "abc123", agentId: "a-1", agentName: "Ada", using: ["computer"] }]);
    const l = { trayStopUse: "Parar {agent}", trayResume: "Retomar", trayScreenStop: "Parar controle" };
    const working = menuTemplate(l, true);
    expect(working.find((item) => item.label === "Parar controle")?.accelerator).toBeUndefined();
    setActions({ choose: (id) => chosen.push(id), clicked: () => {}, stopRegistered: () => true });
    expect(menuTemplate(l, true).find((item) => item.label === "Parar controle")).toMatchObject({
      accelerator: "CommandOrControl+Alt+Shift+Space",
      registerAccelerator: false,
    });
    setActions({ choose: (id) => chosen.push(id), clicked: () => {} });
    const labels = working.map((i) => i.label);
    expect(labels.indexOf("Parar controle")).toBe(labels.indexOf("Retomar") + 1);
    expect(labels.indexOf("Parar Ada")).toBe(labels.indexOf("Parar controle") + 2);
    (working.find((i) => i.label === "Parar Ada")?.click as (() => void) | undefined)?.();
    expect(chosen).toEqual(["cu:abc123:a-1"]);
    expect(menuTemplate(l, false).map((i) => i.label)).not.toContain("Parar Ada");
  });
});

describe("the main process's own requests to a runner", () => {
  test("a reply is taken by its id and never reaches the windows; other lines pass", async () => {
    const written: string[] = [];
    const asks = new RunnerAsks((line) => written.push(line), 1000);
    const asked = asks.ask({ type: "computerUse.list" });
    const sent = JSON.parse(written[0] ?? "{}");
    expect(sent.type).toBe("computerUse.list");
    expect(asks.take('{"type":"event","event":{"kind":"activity"}}')).toBe(false);
    expect(asks.take('{"type":"reply","id":"app-1","ok":true}')).toBe(false);
    expect(asks.take(JSON.stringify({ type: "reply", id: sent.id, ok: true, data: { agents: [] } }))).toBe(true);
    expect(await asked).toEqual({ agents: [] });
  });

  test("an older runner's refusal, no answer or a broken pipe all read as none", async () => {
    const written: string[] = [];
    const asks = new RunnerAsks((line) => written.push(line), 30);
    const refused = asks.ask({ type: "computerUse.stop", agentId: "a" });
    const id = JSON.parse(written[0] ?? "{}").id;
    asks.take(JSON.stringify({ type: "reply", id, ok: false, error: { code: "bad_request", message: "?" } }));
    expect(await refused).toBeNull();
    expect(await asks.ask({ type: "computerUse.list" })).toBeNull();
    const broken = new RunnerAsks(() => {
      throw new Error("EPIPE");
    });
    expect(await broken.ask({ type: "computerUse.list" })).toBeNull();
    const gone = new RunnerAsks(() => {}, 10_000);
    const waiting = gone.ask({ type: "computerUse.list" });
    gone.forget();
    expect(await waiting).toBeNull();
  });
});
