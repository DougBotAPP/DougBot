import { expect, test } from "bun:test";
import { TASK_MANAGER_IDLE_POLL_MS, TASK_MANAGER_POLL_MS, taskManagerPoll } from "../src/api/queries.ts";

const busy = { tasks: [{}] } as unknown as Parameters<typeof taskManagerPoll>[1];

test("the task manager follows a task closely and asks rarely while there is none", () => {
  expect(taskManagerPoll(TASK_MANAGER_POLL_MS, busy)).toBe(TASK_MANAGER_POLL_MS);
  expect(taskManagerPoll(TASK_MANAGER_POLL_MS, undefined)).toBe(TASK_MANAGER_POLL_MS);
  expect(taskManagerPoll(TASK_MANAGER_POLL_MS, { tasks: [] })).toBe(TASK_MANAGER_IDLE_POLL_MS);
});

test("a slower poll keeps its pace, and one turned off stays off", () => {
  expect(taskManagerPoll(30_000, { tasks: [] })).toBe(30_000);
  expect(taskManagerPoll(30_000, busy)).toBe(30_000);
  expect(taskManagerPoll(false, { tasks: [] })).toBe(false);
});
