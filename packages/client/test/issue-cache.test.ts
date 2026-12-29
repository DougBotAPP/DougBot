import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { dropIssueFromLists, isIssue, issueListsOf, listTakes, writeIssues } from "../src/api/issue-cache";
import { keys } from "../src/api/keys";
import type { Issue } from "../src/api/types";

const writeIssueIntoLists = (qc: QueryClient, org: string, issue: Issue) => writeIssues(qc, org, [issue]);

const issue = (over: Partial<Issue> = {}): Issue =>
  ({
    id: "i1",
    number: 1,
    title: "Login devolve 401",
    description: "",
    status: "todo",
    columnId: "col-todo",
    boardRank: 0,
    priority: "normal",
    project: null,
    assignees: [],
    labels: [],
    dueDate: null,
    criteria: [],
    createdBy: { type: "person", id: "u1" },
    source: { type: "manual" },
    channelId: null,
    audience: { mode: "everyone", userIds: [], channelId: null },
    parentIssueId: null,
    pullRequests: [],
    githubUrl: null,
    artifacts: [],
    work: null,
    blocked: null,
    backgroundWork: null,
    conversation: null,
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...over,
  }) as Issue;

test("a task's answer lands in every list that holds it, without a read", () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.issueList("o1", ""), [issue(), issue({ id: "i2", number: 2, title: "Outra" })]);
  writeIssueIntoLists(qc, "o1", issue({ title: "Login devolve 401 no Safari" }));
  const list = qc.getQueryData<Issue[]>(keys.issueList("o1", ""));
  expect(list?.map((i) => i.title)).toEqual(["Login devolve 401 no Safari", "Outra"]);
});

test("a new task goes into the board's list, and only where it belongs", () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.issueList("o1", ""), [issue()]);
  qc.setQueryData(keys.issueList("o1", "", "p1"), [issue()]);
  qc.setQueryData(keys.issueList("o1", "", "none"), [issue()]);
  qc.setQueryData(keys.issueList("o1", "login"), [issue()]);
  writeIssueIntoLists(
    qc,
    "o1",
    issue({ id: "i2", number: 2, project: { id: "p2", name: "Outro", color: "sky", archived: false } }),
  );
  // The whole workspace's board takes it; another project's and the no-project board don't; a search's is the server's.
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", ""))?.map((i) => i.id)).toEqual(["i2", "i1"]);
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "", "p1"))?.map((i) => i.id)).toEqual(["i1"]);
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "", "none"))?.map((i) => i.id)).toEqual(["i1"]);
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "login"))?.map((i) => i.id)).toEqual(["i1"]);
});

test("its own project's board takes it", () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.issueList("o1", "", "p1"), []);
  writeIssueIntoLists(qc, "o1", issue({ project: { id: "p1", name: "Site", color: "sky", archived: false } }));
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "", "p1"))?.map((i) => i.id)).toEqual(["i1"]);
});

test("a task that went to another project leaves that project's board", () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.issueList("o1", "", "p1"), [issue(), issue({ id: "i2", number: 2 })]);
  qc.setQueryData(keys.issueList("o1", "", "p2"), []);
  writeIssueIntoLists(qc, "o1", issue({ project: { id: "p2", name: "Padaria", color: "rose", archived: false } }));
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "", "p1"))?.map((i) => i.id)).toEqual(["i2"]);
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "", "p2"))?.map((i) => i.id)).toEqual(["i1"]);
});

test("a deleted task leaves every list it was in", () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.issueList("o1", ""), [issue(), issue({ id: "i2", number: 2 })]);
  qc.setQueryData(keys.issueList("o1", "login"), [issue()]);
  dropIssueFromLists(qc, "o1", "i1");
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", ""))?.map((i) => i.id)).toEqual(["i2"]);
  expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "login"))).toEqual([]);
});

test("only a task's whole view counts as one, not a comment of its conversation", () => {
  expect(isIssue(issue())).toBe(true);
  expect(isIssue({ id: "a1", kind: "comment", text: "Feito." })).toBe(false);
  expect(isIssue(null)).toBe(false);
  expect(listTakes(keys.issueList("o1", ""), issue())).toBe(true);
  expect(listTakes(keys.issueList("o1", "401"), issue())).toBe(false);
});

test("the lists are exactly the task lists under a workspace's issues", () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.issueList("o1", ""), []);
  qc.setQueryData(keys.issue("o1", 1), issue());
  qc.setQueryData(keys.issueActivity("o1", "i1"), []);
  qc.setQueryData(keys.issueProjects("o1"), { projects: [] });
  const lists = qc.getQueriesData({ ...issueListsOf("o1") });
  expect(lists.map(([key]) => key)).toEqual([keys.issueList("o1", "")]);
});
