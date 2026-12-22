import { expect, test } from "bun:test";
import { resources } from "@dougbot/i18n";
import i18next from "i18next";
import { ApiError } from "../src/api/http";
import { toolActivity } from "../src/lib/activity";
import { errorText, hasWordsFor } from "../src/lib/errors";

test("ee4f5ca15b 0ba0e9cfd7: native app work keeps its activity through the bridge without taking over other apps", () => {
  for (const prefix of ["", "mcp__agentes__"]) {
    for (const name of ["apps_list", "apps_read", "apps_act"]) {
      const tool = prefix + name;
      expect(toolActivity(`mcp__external__${name}`)).toEqual({ kind: "consulting", app: "external" });
      for (const variant of [tool, tool.toUpperCase(), ` ${tool} `]) {
        expect(toolActivity(variant).kind).toBe("usingScreen");
      }
    }
    expect(toolActivity(`${prefix}apps_catalog`).kind).toBe("findingTools");
    expect(toolActivity(`${prefix}apps_read_more`).kind).not.toBe("usingScreen");
  }
});

test("0ba0e9cfd7: every language explains a changed target and each refusal of a spoken action", async () => {
  for (const lng of Object.keys(resources)) {
    const i18n = i18next.createInstance();
    await i18n.init({ lng, resources, fallbackLng: false, initAsync: false });
    const lines = new Set<string>();
    for (const [code, key] of [
      ["approval.point_changed", "errors.approval.pointChanged"],
      ["live_voice.invalid_app", "liveVoice.errors.invalidApp"],
      ["live_voice.invalid_command", "liveVoice.errors.invalidCommand"],
      ["live_voice.pointer_unavailable", "liveVoice.errors.pointerUnavailable"],
    ] as const) {
      expect(hasWordsFor(code)).toBe(true);
      const error = new ApiError(code.startsWith("approval.") ? 409 : 400, code, "Internal detail");
      const line = errorText(i18n.t, error, lng);
      expect(line).toBe(i18n.t(key));
      expect(line).not.toBe(key);
      expect(line.trim().length).toBeGreaterThan(0);
      expect(line).not.toContain(error.message);
      lines.add(line);
    }
    expect(lines.size).toBe(4);
  }
});
