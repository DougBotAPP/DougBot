import { describe, expect, test } from "bun:test";
import type { Issue, IssuePatch } from "../src";
import { patchedIssue } from "../src/api/work-queries";

const issue = {
  id: "i1",
  number: 7,
  title: "Antes",
  status: "todo",
  priority: "low",
  assignees: [],
} as unknown as Issue;

describe("a task changed on screen before the server answers", () => {
  test("its plain fields take the patch at once", () => {
    const next = patchedIssue(issue, { status: "done", priority: "high", title: "Depois" } as unknown as IssuePatch);
    expect(next).toMatchObject({ status: "done", priority: "high", title: "Depois", number: 7 });
  });
  test("what changes shape (assignees as ids) or the task lacks waits for the server", () => {
    const next = patchedIssue(issue, { assigneeIds: ["a"], assignees: ["a"] } as unknown as IssuePatch);
    expect(next).toEqual(issue);
  });
  test("a file taken off leaves its attachments at once", () => {
    const withFiles = { ...issue, artifacts: [{ id: "a1" }, { id: "a2" }] } as unknown as Issue;
    const next = patchedIssue(withFiles, { removeFiles: ["a1"] });
    expect(next.artifacts.map((f) => f.id)).toEqual(["a2"]);
  });
});
