import { afterEach, expect, test } from "bun:test";
import {
  createIssue,
  duplicateRoutine,
  getIssue,
  issueFromMessage,
  postPersonMessage,
  updateIssue,
  updateRoutine,
} from "../src";
import { skillBlurb } from "../src/context";
import { liveTitle } from "../src/live-activities";
import { createReminder, routineNameOf, updateReminder } from "../src/routines";
import { setupEach } from "./fixtures";
import { channelRoutine, minutesFromNow, routineDeps, routineRow } from "./routine-fixtures";

const setup = setupEach(afterEach);

test("bb14439541 79702f5f28: titles and skill descriptions keep a whole word past their own threshold", () => {
  for (const [limit, after, read] of [
    [60, 30, routineNameOf],
    [200, 100, skillBlurb],
    [40, 26.4, (body: string) => liveTitle({ body })],
  ] as const) {
    for (let at = 1; at < limit; at++) {
      const prefix = "x".repeat(at);
      const source = `${prefix} ${"y".repeat(limit)}`;
      expect(read(source)).toBe(`${at > after ? prefix : source.slice(0, limit - 1)}…`);
    }
    for (const unit of ["🚀", "🇧🇷", "👩🏿‍💻", "a\u0301"])
      for (let i = 1; i < unit.length; i++) {
        const prefix = "z".repeat(limit - 1 - i);
        expect(read(`${prefix + unit}end`)).toBe(`${prefix}…`);
      }
  }
});

test("ac4bede1aa: a task title uses visible prose, preserving the last whole character", async () => {
  const f = await setup();
  const deps = routineDeps(f);
  for (const glyph of ["👩🏿‍💻", "🚀", "🇧🇷", "x\u0308"]) {
    const title = "x".repeat(119);
    const body = `## Intro\n\n**${title}${glyph}**\n\n${"further details\n".repeat(60)}`;
    const msg = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, { body });
    const task = await issueFromMessage(deps, f.owner.id, f.org.id, msg.id);
    expect(task.title).toBe(title);
    expect(task.description).toBe(msg.body);
  }
});

test("687497144c: a length limit cannot write a broken pair on creation or edit", async () => {
  const f = await setup();
  const { org, owner } = f;
  const deps = routineDeps(f);
  const person = { type: "person" as const, userId: owner.id };
  for (const glyph of ["🚀", "𐀀"]) {
    const fill = (max: number) => "x".repeat(max - 1);
    const crosses = (max: number) => `${fill(max) + glyph}end`;
    const data = { title: crosses(300), description: crosses(50000), criteria: [crosses(500)], labels: [crosses(40)] };
    const issue = await createIssue(deps, person, org.id, data);
    const expected = { title: fill(300), description: fill(50000), labels: [fill(40)] };
    expect(issue).toMatchObject(expected);
    expect(issue.criteria[0]?.text).toBe(fill(500));
    await updateIssue(deps, person, org.id, issue.id, { title: "New", description: "Fresh", labels: [] });
    await updateIssue(deps, person, org.id, issue.id, {
      title: data.title,
      description: data.description,
      labels: data.labels,
    });
    expect(await getIssue(f.db, person, org.id, { id: issue.id })).toMatchObject(expected);
    const input = { name: crosses(120), prompt: crosses(10000) };
    const routine = await channelRoutine(f, input);
    for (const item of [
      routine,
      await duplicateRoutine(deps, owner.id, org.id, routine.id, { name: input.name }),
      await updateRoutine(deps, owner.id, org.id, routine.id, input),
    ]) {
      expect(await routineRow(f, item.id)).toMatchObject({ name: fill(120), prompt: fill(10000) });
    }
    const message = `${crosses(60).padEnd(1999, "w") + glyph}end`;
    const reminder = await createReminder(deps, owner.id, org.id, {
      agentId: f.agent.id,
      channelId: f.general.id,
      threadId: null,
      timezone: "UTC",
      at: minutesFromNow(60),
      description: "Later",
      message,
    });
    expect(reminder.message).toBe(message.slice(0, 1999));
    expect((await routineRow(f, reminder.id)).name).toBe(fill(60));
    await updateReminder(deps, owner.id, org.id, reminder.id, { message: `y${message.slice(1)}` });
    expect(await routineRow(f, reminder.id)).toMatchObject({
      name: `y${fill(59)}`,
      prompt: `y${message.slice(1, 1999)}`,
    });
  }
});

test("a single oversized grapheme never persists as an empty task or reminder name", async () => {
  const f = await setup();
  const deps = routineDeps(f);
  const { org, owner } = f;
  const person = { type: "person" as const, userId: owner.id };
  const long = `q${"\u0301".repeat(310)}`;
  const issue = await createIssue(deps, person, org.id, { title: "Keep" });
  await expect(updateIssue(deps, person, org.id, issue.id, { title: long })).rejects.toThrow("title is required");
  expect((await getIssue(f.db, person, org.id, { id: issue.id })).title).toBe("Keep");
  const routine = await channelRoutine(f, { name: "Regular" });
  const copy = await duplicateRoutine(deps, owner.id, org.id, routine.id, { name: long });
  expect((await routineRow(f, copy.id)).name).toBe("Regular (copy)");
  const reminder = await createReminder(deps, owner.id, org.id, {
    agentId: f.agent.id,
    channelId: f.general.id,
    threadId: null,
    timezone: "UTC",
    at: minutesFromNow(60),
    description: "Later",
    message: long,
  });
  expect((await routineRow(f, reminder.id)).name).toBe("…");
  await updateReminder(deps, owner.id, org.id, reminder.id, { message: `${long}!` });
  expect((await routineRow(f, reminder.id)).name).toBe("…");
});
