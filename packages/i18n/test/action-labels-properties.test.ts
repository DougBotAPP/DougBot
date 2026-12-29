import { expect, test } from "bun:test";
import i18next from "i18next";
import { resources } from "../src";
import { LOCALE_CODES } from "../src/locale";

for (const lng of LOCALE_CODES) {
  const instance = i18next.createInstance();
  await instance.init({ lng, resources, fallbackLng: false, interpolation: { escapeValue: false } });
  const label = (key: string, vars: Record<string, string> = {}) => {
    const text = instance.t(key, vars);
    expect(text).not.toBe(key);
    expect(text.trim()).not.toBe("");
    expect(text).not.toContain("{{");
    return text;
  };

  test(`${lng} shared controls keep their own short, usable labels`, () => {
    const actions = [
      "open",
      "undo",
      "edit",
      "send",
      "connect",
      "download",
      "selectAll",
      "cancel",
      "save",
      "close",
      "copy",
      "copyLink",
      "reload",
      "back",
      "retry",
    ];
    for (const action of actions) expect(label(`common.${action}`)).not.toContain("\n");
    expect(label("common.copy")).not.toBe(label("common.copyLink"));
    // c9588516dd: the tab names the source, the field asks for the link.
    expect(label("skills.tab.github")).toBe("GitHub");
    expect(label("skills.tab.github")).not.toBe(label("skills.githubUrl"));
    // 9d7a3475dc: Escape no longer stops a task.
    expect(label("run.stopHint")).not.toMatch(/esc(?:ape)?|⎋/i);
    // 3f54ea453c: playback failure and the retry action have separate labels.
    expect(label("voice.cantPlay")).not.toBe(label("common.retry"));
    // c020cd3223: both the loss and the fresh setup explicitly name Doug.
    for (const key of ["resetOrg.goes", "resetOrg.fresh"]) expect(label(key)).toContain("Doug");
    // ef66138e0e: the everyone tooltip uses the same accessible name as other info buttons.
    const who = label("receipts.everyone.who");
    expect(label("common.about", { label: who })).toContain(who);
  });

  test(`${lng} notices preserve the affected machine, program and download folder literally`, () => {
    for (const value of ["A & B", "蒼 / µ", "$1-$&", "e\u0301", "x.y"]) {
      // c5732919b3
      const program = `app-${value}`,
        computer = `host-${value}`;
      const failure = label("brain.reasons.system", { program, computer });
      expect(failure).toContain(program);
      expect(failure).toContain(computer);
      // 2a29498834
      const folder = `/data/${value}`;
      expect(label("common.downloadedIn", { folder })).toContain(folder);
      expect(label("common.showInFolder")).not.toContain(folder);
    }
  });

  test(`${lng} receipts preserve references and distinguish the reader from an unassigned task`, () => {
    for (const number of ["1", "42", "100000"]) {
      const title = `Item ${number}`,
        refs = `#${number}, #73`,
        fields = "α + β";
      // 9811cf35ae
      for (const many of [false, true]) {
        const base = many ? "agentActions.several.issue" : "agentActions.issue";
        const lines = ["you", "none"].map((context) => label(`${base}.assigned_${context}`, { number, title, refs }));
        expect(new Set(lines).size).toBe(2);
        for (const line of lines) {
          expect(line).toContain(many ? refs : title);
          if (!many) expect(line).toContain(number);
        }
      }
      // 3fc416efa1
      for (const kind of ["issue", "routine"]) {
        const text = label(`agentActions.several.${kind}.updated`, { fields, refs });
        expect(text).toContain(refs);
        expect(text).toContain(fields);
      }
    }
  });
}
