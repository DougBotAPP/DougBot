import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  foldersByClient,
  tasksTogether,
  taskVideoCounts,
  type VideoReviewNote,
  type VideoReviewSummary,
  videoTask,
} from "@dougbot/client";
import { array, bool, exhaust, forAll, int, tuple } from "@dougbot/ui/testing/property";
import { parse } from "postcss";
import { noteRows } from "../src/components/video-review/playback";

const read = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");
function styles(path: string, selector: string, lh = false, maxWidth?: number) {
  const values = new Map<string, string>();
  parse(read(path)).walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return;
    if (
      maxWidth &&
      !(
        rule.parent?.type === "atrule" &&
        rule.parent.name === "media" &&
        rule.parent.params === `(max-width: ${maxWidth}px)`
      )
    )
      return;
    if (rule.parent?.type === "atrule" && rule.parent.name === "supports" && !lh) return;
    rule.walkDecls((d) => {
      values.set(d.prop, d.value);
    });
  });
  return values;
}

test("b895cab6f2 review pills on glass keep an opaque foreground even without an on-ink override", () => {
  for (const [path, selector] of [
    ["pages/video-review.css", '.vr-parts__one[aria-current="page"]'],
    ["components/video-review/task-video.css", '.tvd-step[data-state="done"] .tvd-step__mark'],
  ] as const) {
    const fg = styles(path, selector).get("color");
    exhaust([true, false], (override) => {
      const value = fg?.replace(/var\(--on-ink, (.*)\)/, override ? "#fff" : "$1").replace("var(--bg)", "#000");
      expect(value).toBe(override ? "#fff" : "#000");
    });
  }
});

test("127dfccbc6 and 78de41e4a2 the phone decision, quote and send controls align to the first line with or without lh", () => {
  const page = "pages/video-review.css",
    button = ".vr-decide__acts > .ac-btn";
  const controls = styles(page, button);
  expect(controls.get("white-space")).toBe("normal");
  expect(controls.get("height")).toBe("auto");
  expect(controls.get("grid-template-columns")).toBe("auto minmax(0, max-content)");
  expect(read("components/blocks/CreativeReview.tsx")).toContain('<blockquote className="ac-iconline">');
  expect(read("chat/SendChecks.tsx").match(/<section className="send-check ac-iconline"/g)).toHaveLength(2);
  exhaust([false, true], (lh) => {
    const lead = lh ? "0.5lh" : "11px";
    const icon = styles(page, `${button} > .ac-icon`, lh);
    const shared = styles("../../../packages/ui/src/styles/components.css", ".ac-iconline > :first-child", lh);
    for (const style of [icon, shared]) expect(style.get("translate")).toBe(`0 calc(${lead} - var(--cap-mid) - 50%)`);
    const marker = styles("components/usage-line.css", ".usage-card__row[data-kind] dt::before", lh);
    expect(marker.get("margin-top")).toBe(`calc(${lh ? "0.5lh" : "0.7em"} - var(--cap-mid) - var(--space-1))`);
  });
});

test("a selected comment overrides nearby marks even outside the scene, without remaking inactive rows", () => {
  forAll(tuple(array(tuple(bool, bool)), int(0, 25), bool), ([flags, at, select]) => {
    const notes = flags.map((_, i) => ({ id: String(i) }) as VideoReviewNote);
    const scene = notes.filter((_, i) => flags[i]?.[0]);
    const near = notes.filter((_, i) => flags[i]?.[1]);
    const selected = select ? notes[at] : undefined;
    const render = noteRows(scene, (note, active) => ({ note, active }));
    const base = render();
    const actual = render(selected, near);
    expect(actual.map((r) => r.note)).toEqual(scene);
    for (const [i, row] of actual.entries()) {
      const active = selected ? row.note === selected : near.includes(row.note);
      expect(row.active).toBe(active);
      expect(row === base[i]).toBe(!active);
    }
    expect(render()).toBe(base);
  });
});

test("18d5b32eb9 task videos stay together in part order while designs and untasked videos stand alone", () => {
  forAll(array(tuple(bool, int(0, 4), int(0, 5), bool), { max: 65 }), (inputs) => {
    const rows = inputs.map(
      ([video, task, part, client], i) =>
        ({
          id: String(i),
          medium: video ? "video" : "design",
          taskId: task ? String(task) : null,
          taskPart: part || null,
          client: client ? ` ${task} ` : " ",
        }) as VideoReviewSummary,
    );
    const copy = rows.slice();
    const folders = foldersByClient(rows);
    const clients = [...new Set(rows.map((r) => (r.client ?? "").trim()).filter(Boolean))];
    if (rows.some((r) => !r.client?.trim())) clients.push("");
    expect(folders.map((f) => f.client)).toEqual(clients);
    for (const list of [rows, ...folders.map((f) => f.rows)]) {
      const task = (r: VideoReviewSummary) => (r.medium === "video" && r.taskId ? r.taskId : undefined);
      const expected = list
        .filter((r, i) => !task(r) || list.findIndex((n) => task(n) === task(r)) === i)
        .map((r) =>
          task(r) ? list.filter((n) => task(n) === task(r)).sort((a, b) => (a.taskPart ?? 1) - (b.taskPart ?? 1)) : [r],
        );
      expect(tasksTogether(list)).toEqual(expected);
      expect(list.map(videoTask)).toEqual(list.map(task));
    }
    expect(rows).toEqual(copy);
  });
});

test("task headers count every video once across filters, folders and snapshot changes", () => {
  forAll(array(tuple(bool, int(0, 5), bool, bool), { max: 80 }), (inputs) => {
    const rows = inputs.map(
      ([video, task, approved, visible], i) =>
        ({
          id: String(i),
          medium: video ? "video" : "design",
          taskId: task ? String(task) : null,
          status: approved ? "approved" : "changes",
          client: visible ? "A" : "B",
        }) as VideoReviewSummary,
    );
    const counts = taskVideoCounts(rows);
    for (const list of [
      rows,
      ...foldersByClient(rows).map((f) => f.rows),
      rows.filter((r) => r.status === "changes"),
    ]) {
      for (const parts of tasksTogether(list)) {
        const first = parts[0];
        if (parts.length < 2 || !first) continue;
        const id = first.taskId ?? "";
        const videos = rows.filter((r) => r.medium === "video" && r.taskId === id);
        expect(counts(id)).toEqual({
          total: videos.length,
          approved: videos.filter((r) => r.status === "approved").length,
        });
      }
    }
    const updated = taskVideoCounts(rows.filter((r) => r.status === "changes"));
    for (const id of ["1", "2", "3", "4", "5", "missing"]) {
      const prior = counts(id);
      expect(updated(id)).toEqual({ total: prior.total - prior.approved, approved: 0 });
      expect(counts(id)).toEqual(prior);
    }
  });
});

test("single videos skip the full scan and multiple headers share a single pass", () => {
  for (const n of [0, 1, 8, 5000]) {
    let reads = 0;
    const rows = Array.from(
      { length: n },
      (_, i) =>
        ({
          medium: "video",
          get taskId() {
            reads++;
            return String(i);
          },
        }) as VideoReviewSummary,
    );
    const counts = taskVideoCounts(rows);
    expect(tasksTogether(rows).every((group) => group.length === 1)).toBe(true);
    expect(reads).toBe(n);
    for (let i = 0; i < n; i++) counts(String(i));
    expect(reads).toBe(2 * n);
  }
});

test("93510d523d the link input and its attachment button follow the same height token", () => {
  expect(read("components/video-review/Attachments.tsx")).toContain('<Button size="sm" icon="attach"');
  const input = styles("pages/video-review.css", ".vr-attach__link");
  const button = styles("../../../packages/ui/src/styles/components.css", ".ac-btn--sm");
  for (const control of [input, button]) expect(control.get("height")).toBe("var(--control-h-sm)");
});

test("17b088d7ac the selection bar wraps and a centered phone popover keeps both gutters", () => {
  const page = "pages/video-review.css";
  expect(styles(page, ".vr-pickbar").get("flex-wrap")).toBe("wrap");
  const pop = styles(page, ".vr-pop.dr-pop", false, 639);
  expect(pop.get("inset-inline-start")).toBe("50%");
  expect(pop.get("inset-inline-end")).toBe("auto");
  expect(pop.get("translate")).toBe("-50% 0");
  const width = pop.get("width")?.match(/^min\((\d+)px, calc\(100vw - (\d+)px\)\)$/);
  expect(width).toBeTruthy();
  exhaust(
    Array.from({ length: 360 }, (_, i) => 280 + i),
    (viewport) => {
      const actual = Math.min(Number(width?.[1]), viewport - Number(width?.[2]));
      expect(actual).toBe(Math.min(360, viewport - 32));
      expect((viewport - actual) / 2).toBeGreaterThanOrEqual(16);
    },
  );
});

test("a9eba080a6 phone rows can wrap or give the title a shrinkable column beside the cover and optional tick", () => {
  const row = ".vr-row:not(.vr-row--icon)";
  const phone = (selector: string) => styles("pages/video-review.css", selector, false, 480);
  if (phone(".vr-row").get("flex-wrap") === "wrap") {
    expect(phone(".vr-row__words").get("flex")).toBe("1 1 140px");
    expect(phone(".vr-row > .ac-chip").get("margin-left")).toBe("0");
    return;
  }
  expect(phone(row).get("display")).toBe("grid");
  expect(phone(`${row} > .vr-row__words`).get("display")).toBe("contents");
  exhaust([true, false], (selecting) => {
    const selector = selecting ? `${row}:has(> .vr-row__tick)` : row;
    const columns = phone(selector).get("grid-template-columns");
    expect(columns).toBe(`${"auto ".repeat(selecting ? 2 : 1)}minmax(0, 1fr)`);
    expect(phone(`${selector} .vr-row__title`).get("grid-column")).toBe(selecting ? "3" : "2");
  });
  for (const child of [" .vr-row__meta", " > .ac-chip"]) expect(phone(row + child).get("grid-column")).toBe("1 / -1");
});

test("cc24f6a93a covers and avatars align to the first line with either line height fallback", () => {
  const page = "pages/video-review.css";
  exhaust([false, true], (lh) => {
    const lead = lh ? "0.5lh" : "11px";
    const title = styles(page, ".vr-row:has(> .vr-row__cover) .vr-row__title", lh);
    const avatar = styles(page, ".vr-row:not(.vr-row--icon) > .ac-avatar--sm", lh);
    expect(title.get("margin-block-start")).toBe(`calc(var(--cap-top) - ${lead})`);
    expect(avatar.get("translate")).toBe(`0 calc(${lead} - var(--cap-mid) - 50%)`);
  });
});

test("e1cdd0bda6 review cards and upload controls show keyboard focus only outside pointer mode", () => {
  for (const [file, selector] of [
    ["review-cards", ".vr-card"],
    ["task-video", ".tvd-drop"],
    ["task-video", ".tvd-video__head"],
  ] as const) {
    const path = `components/video-review/${file}.css`;
    const focus = `${selector}:focus-visible`;
    expect(styles(path, focus).size).toBe(0);
    expect(styles(path, `html:not([data-pointer]) ${focus}`).get("box-shadow")).toBe("var(--focus-ring)");
  }
});

test("d766f9e9f2 the review carousel keeps contrasting focus inside the slide and outside the navigation", () => {
  const path = "components/video-review/review-cards.css";
  exhaust(["slide", "nav"], (kind) => {
    const focus = `.vr-post__${kind}:focus-visible`;
    expect(styles(path, focus).size).toBe(0);
    const keyboard = styles(path, `html:not([data-pointer]) ${focus}`);
    expect(keyboard.get("outline")).toBe(kind === "slide" ? "2px solid #fff" : "2px solid #3897f0");
    expect(keyboard.get("outline-offset")).toBe(kind === "slide" ? "-4px" : "2px");
  });
});
