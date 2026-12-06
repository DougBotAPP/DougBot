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
});
