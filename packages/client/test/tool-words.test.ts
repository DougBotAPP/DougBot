import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STRINGS } from "@dougbot/i18n";
import { forAll, pick, string, tuple } from "@dougbot/ui/testing/property";
import { type ActivityKind, toolActivity } from "../src/lib/activity";

const ENGINE = join(import.meta.dir, "../../engine/src");

/** Not tools a person reads about: the choice to stay silent, and an approval rule's own name. */
const NO_LINE = new Set(["pass", "command", "decide_approvals"]);

/** Every tool the engine defines: `name: "…"` in its tool files, the `*_TOOL` names, and `BUILTIN_TOOL_INFO`. */
function engineTools() {
  const names = new Set<string>();
  for (const file of readdirSync(ENGINE, { recursive: true }) as string[]) {
    if (!file.endsWith(".ts")) continue;
    const source = readFileSync(join(ENGINE, file), "utf8");
    if (/tools?\b|tools\/|blocks|works/.test(file))
      for (const m of source.matchAll(/\bname:\s*"([a-z]+(?:_[a-z0-9]+)+)"/g)) names.add(m[1] ?? "");
    for (const m of source.matchAll(/export const [A-Z_]+_TOOL\s*=\s*"([a-z_]+)"/g)) names.add(m[1] ?? "");
  }
  const access = readFileSync(join(ENGINE, "access.ts"), "utf8");
  const info = access.slice(
    access.indexOf("BUILTIN_TOOL_INFO: Record"),
    access.indexOf("\n};", access.indexOf("BUILTIN_TOOL_INFO: Record")),
  );
  for (const m of info.matchAll(/^ {2}([a-z_]+): \{/gm)) names.add(m[1] ?? "");
  return [...names].filter((n) => !NO_LINE.has(n)).sort();
}

describe("the engine's tools and the words for them", () => {
  const tools = engineTools();

  test("the scan finds the engine's tools", () => {
    expect(tools.length).toBeGreaterThan(100);
    for (const name of ["web_search", "show_block", "send_dm", "vault_list"]) expect(tools).toContain(name);
  });

  test("every engine action keeps its activity across the bridge, with its own words in every language", () => {
    const kinds = new Set<ActivityKind>();
    for (const name of tools) {
      const expected = toolActivity(name);
      expect(["consulting", "usingTool"]).not.toContain(expected.kind);
      expect(toolActivity(`mcp__agentes__${name}`)).toEqual(expected);
      kinds.add(expected.kind);
    }
    for (const [locale, strings] of Object.entries(STRINGS)) {
      const chat = strings.chat as { activity: Record<string, string>; work: { step: Record<string, string> } };
      const missing = [...kinds].filter((k) => !chat.activity[k]?.trim() || !chat.work.step[k]?.trim());
      expect({ locale, missing }).toEqual({ locale, missing: [] });
    }
  });

  test("a tool or service name never resolves to an inherited method or its prototype", () => {
    for (const key of Object.getOwnPropertyNames(Object.prototype)) {
      for (const name of [key, `mcp__agentes__${key}`, `${key}_list`, `mcp__${key}__list_items`]) {
        const { kind, app } = toolActivity(name);
        expect(typeof kind).toBe("string");
        if (app !== undefined) expect(typeof app).toBe("string");
      }
      expect(toolActivity("mail_box_read", null, null, { service: key }).app).toBe("Email");
    }
  });

  test("the built-in action wins over connector labels, casing and surrounding whitespace", () => {
    const actions = Object.entries({
      // ca2f141bc0, 9c1115e97e
      share_call_screen: "usingScreen",
      show_call_file: "fetchingFile",
      // df6c4e9cbd
      create_app: "creatingApp",
      edit_app: "editingApp",
      write_app: "editingApp",
      read_app: "readingApp",
      query_app_data: "readingAppData",
      write_app_data: "writingAppData",
      trace_change: "tracingChange",
      // 5dbe960cbd
      analyze_reference_video: "analyzingReferenceVideo",
      check_video_edit: "checkingVideoEdit",
      // ccc4bcaf71
      home_widgets: "readingWidgets",
      list_home_widgets: "readingWidgets",
      create_home_widget: "creatingWidget",
      change_home_widget: "updatingWidget",
      update_home_widget: "updatingWidget",
      // 6dc6386e92
      person_browser_open_sessions: "browsing",
      inspect_ai: "checkingUsage",
      // 6927526d2e
      whatsapp_group_info: "readingWhatsApp",
      whatsapp_send_poll: "sendingWhatsApp",
      schedule_once: "schedulingAction",
      // 402f2597f7
      person_browser_hand_over: "browsing",
      find_reviews: "readingIssues",
      // 784e92eb1f
      publish_bot_to_marketplace: "publishingMarketplace",
      publish_skill_to_marketplace: "publishingMarketplace",
      // 255bec1559, e7fd8d4910, a162d01316, 37e24b85c0, a722c7931d
      release_waiting_agent: "releasingAgent",
      wait_for_device: "waitingForDevice",
      workspace_action: "workingOnWorkspace",
      team_status: "listingTasks",
      follow_up: "followingUp",
      cancel_follow_up: "cancelingFollowUp",
    } satisfies Record<string, ActivityKind>);
    const padding = string({ max: 8, alphabet: " \t\n" });
    for (const [name, kind] of actions) {
      for (const prefix of ["", "mcp__agentes__"]) {
        const direct = prefix + name;
        expect(toolActivity(direct)).toEqual({ kind });
        forAll(
          tuple(padding, padding, pick([direct, direct.toUpperCase()]), pick(["GitHub", "Drive", "Slack"])),
          ([left, right, action, app]) => {
            expect(toolActivity(left + action + right, app)).toEqual({ kind });
          },
          { runs: 16 },
        );
      }
    }
  });

  test("the line before slow work (`say_now`, ADR 0207) is found and reads as posting a message", () => {
    expect(tools).toContain("say_now");
    expect(toolActivity("say_now")).toEqual({ kind: "postingMessage" });
    // Behind a computer brain's bridge too.
    expect(toolActivity("mcp__agentes__say_now")).toEqual({ kind: "postingMessage" });
  });

  test("a word before an underscore names no app: only a catalog connector's prefix or the event's label does", () => {
    expect(toolActivity("himetrica_get").kind).toBe("usingTool");
    expect(toolActivity("himetrica_get", "Himetrica")).toMatchObject({ kind: "consulting", app: "Himetrica" });
    expect(toolActivity("github_list_issues")).toMatchObject({ kind: "consulting", app: "GitHub" });
  });
});
