import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { checkOf, checksWord, type DevCheckStatus, logExcerpt, noteDevGitHubEvent } from "../src/dev/pull";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const branch = "agentes/fix";
const repo = "Acme/Docs";
const payload = { installation: { id: 42 }, repository: { full_name: repo } };
async function start() {
  f = await setup();
  const { db, org, owner, agent, general } = f;
  await db.insert(schema.githubAppInstallations).values({
    orgId: org.id,
    installationId: 42,
    accountLogin: "Acme",
    accountType: "Organization",
    createdByUserId: owner.id,
  });
  const mission = (name: string, devRepo: string | null) => ({
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    threadRootId: crypto.randomUUID(),
    title: name,
    goal: name,
    mainSessionId: crypto.randomUUID(),
    branch: name,
    devRepo,
  });
  const [one] = await db.insert(schema.missions).values(mission(branch, repo)).returning();
  if (!one) throw Error("missing mission");
  const read = async () => (await db.select().from(schema.missions).where(eq(schema.missions.id, one.id)))[0]?.devPull;
  const pull = (fields: Record<string, unknown>, source = repo) =>
    noteDevGitHubEvent({ db }, "pull_request", {
      ...payload,
      pull_request: { number: 4, head: { ref: branch, repo: { full_name: source } }, ...fields },
    });
  return { db, mission, one, read, pull, events: f.listen(general.id), pubsub: f.pubsub };
}

test("338b7b543d: isolated mergeability changes survive refreshes without losing the same pull's checks", async () => {
  const { db, one, pull, read } = await start();
  const initial = { number: 4, title: "Docs", url: "", state: "open", draft: false, checks: "failed" } as const;
  await db.update(schema.missions).set({ devPull: initial }).where(eq(schema.missions.id, one.id));
  for (const [mergeable, mergeable_state, merge] of [
    [false, "dirty", "conflict"],
    [true, "behind", "behind"],
    [null, "unknown", "checking"],
    [true, "blocked", "blocked"],
    [true, "clean", "ready"],
  ] as const) {
    for (const _ of [1, 2]) {
      expect(await pull({ title: "Docs", mergeable, mergeable_state })).toBe(1);
      expect(await read()).toEqual({ ...initial, merge });
    }
  }
  await pull({ number: 5, title: "Next" });
  expect((await read())?.checks).toBe("none");
});

test("687497144c bfc2c4b195: pull titles and links round-trip through the mission's jsonb", async () => {
  const { pull, read } = await start();
  for (const ch of ["🍏", "𠮷", "𝕔"]) {
    for (const delta of [-2, -1, 0, 1]) {
      const title = `${"x".repeat(300 + delta) + ch}!`;
      const html_url = "https://example.org/".padEnd(2000 + delta, "a") + ch;
      expect(await pull({ title, html_url })).toBe(1);
      const got = await read();
      expect(got?.title).toBe(title.slice(0, delta === -1 ? 299 : 300));
      expect(got?.url).toBe(html_url.slice(0, delta === -1 ? 1999 : 2000));
    }
  }
  await pull({ title: "hi\0\ud800!" });
  expect((await read())?.title).toBe("hi!");
});

test("766aa7c4f9: a branch of a fork must not replace the mission's pull", async () => {
  const { pull, read } = await start();
  await pull({ title: "Docs" });
  for (const name of ["Fork/Docs", "acme/fork", "other/other"]) {
    expect(await pull({ title: "Other", number: 5 }, name)).toBe(0);
    expect((await read())?.title).toBe("Docs");
  }
  expect(await pull({ title: "Updated" }, "acme/DOCS")).toBe(1);
  expect((await read())?.title).toBe("Updated");
});

test("766aa7c4f9: repository names ignore case, branch names and installation ids do not", async () => {
  const { db, mission, events, pubsub } = await start();
  await db
    .insert(schema.missions)
    .values([mission(branch.toUpperCase(), repo), mission(branch, "other/docs"), mission(branch, "acme/docs")]);
  for (const full_name of ["ACME/DOCS", "acme/docs", repo]) {
    for (const id of [41, 42, 43]) {
      const n = id === 42 ? 2 : 0;
      events.length = 0;
      expect(
        await noteDevGitHubEvent({ db, pubsub }, "push", {
          installation: { id },
          repository: { full_name },
          ref: `refs/heads/${branch}`,
        }),
      ).toBe(n);
      expect(events).toHaveLength(n);
    }
  }
});

test("766aa7c4f9: one status read covers all distinct mission branches, including repeated entries", async () => {
  const { db, mission, events, pubsub } = await start();
  const names = Array.from({ length: 24 }, (_, i) => branch + i);
  await db.insert(schema.missions).values(names.map((name) => mission(name, repo)));
  for (const n of [1, 2, 5, names.length]) {
    const branches = [...names.slice(0, n), ...names.slice(0, n).reverse(), "main", `${branch}x`].map((name) => ({
      name,
    }));
    events.length = 0;
    const { result, queries } = await countQueries(() =>
      noteDevGitHubEvent({ db, pubsub }, "status", { ...payload, branches }),
    );
    expect(result).toBe(n);
    expect(events).toHaveLength(n);
    expect(queries).toBe(1);
  }
});

test("766aa7c4f9: two repositories cannot both claim an unbound mission and mix pull data", async () => {
  const { db, one, events, pubsub } = await start();
  for (let i = 0; i < 8; i++) {
    await db.update(schema.missions).set({ devRepo: null, devPull: null }).where(eq(schema.missions.id, one.id));
    events.length = 0;
    const names = [repo, "Other/Example"];
    const results = await Promise.all(
      names.map((full_name) =>
        noteDevGitHubEvent({ db, pubsub }, "pull_request", {
          ...payload,
          repository: { full_name },
          pull_request: { number: 4, title: full_name, head: { ref: branch, repo: { full_name } } },
        }),
      ),
    );
    const [saved] = await db.select().from(schema.missions).where(eq(schema.missions.id, one.id));
    expect([...results].sort()).toEqual([0, 1]);
    expect(events).toHaveLength(1);
    expect(saved?.devRepo).toBe(names[results.indexOf(1)]);
    expect(saved?.devRepo).toBe(saved?.devPull?.title);
  }
});

test("766aa7c4f9: debug lines, commands and literal copies of an annotation are not new failures", () => {
  for (const newline of ["\r\n", "\n"])
    for (const size of [1, 2, 4, 160]) {
      const raw = [
        "##[group]Compile",
        "failure location",
        "##[error]bad ##[error] marker",
        "##[debug]##[error]bad",
        "##[endgroup]",
        "##[command]echo ##[error]",
        "done",
        "",
        ...Array(200).fill("post"),
      ].join(newline);
      const out = logExcerpt(raw, size);
      expect(out).toContain("bad ##[error] marker");
      expect(out).not.toContain("post");
      expect(out.split("\n").length).toBeLessThanOrEqual(size);
    }
});

test("687497144c bfc2c4b195: check names, diagnostics and the end of a log keep whole characters", async () => {
  const { db } = await start();
  for (const ch of ["🛠", "𠮷", "𝕔"]) {
    for (const d of [-2, -1, 0, 1]) {
      const name = "a".repeat(200 + d) + ch;
      const title = "b".repeat(300 + d) + ch;
      const log = logExcerpt(`start${ch}${"c".repeat(24000 + d)}`);
      const check = checkOf({ name, output: { title } });
      await db.execute(sql`select ${JSON.stringify({ check, log })}::jsonb`);
      expect(check.name).toBe(name.slice(0, d === -1 ? 199 : 200));
      expect(check.summary).toBe(title.slice(0, d === -1 ? 299 : 300));
      expect(log).toBe((d === -2 ? ch : "") + "c".repeat(Math.min(24000, 24000 + d)));
    }
  }
  expect(logExcerpt("ab\0c\ud800")).toBe("abc");
});

for (const mode of ["color", "repeated", "long cleanup"]) {
  test(`766aa7c4f9: the annotated error stays in the agent's excerpt despite ${mode}`, () => {
    for (const nl of ["\n", "\r\n"]) {
      for (const time of ["", "2026-01-02T03:04:05.67Z "]) {
        const failure = mode === "color" ? "##[error]\x1b[31mfailed\x1b[0m" : "##[error]failed";
        const cleanup = Array.from({ length: 200 }, (_, i) =>
          mode === "long cleanup" ? "a".repeat(8500) : `cleanup ${i}`,
        );
        if (mode === "repeated") cleanup[195] = "failed";
        const raw = ["##[error]earlier", "test starts", failure, "##[debug]ignore", ...cleanup]
          .map((s) => time + s)
          .join(nl);
        const got = logExcerpt(raw);
        expect(got).toContain("test starts\nfailed");
        expect(got).not.toContain("cleanup 4");
        expect(got.length).toBeLessThanOrEqual(24000);
        expect(logExcerpt(raw, 1)).toBe("failed");
      }
    }
  });
}

test("766aa7c4f9: the aggregate check state is independent of order and duplicate checks", () => {
  const statuses: DevCheckStatus[] = ["queued", "running", "passed", "failed", "skipped", "canceled"];
  for (const a of statuses)
    for (const b of statuses)
      for (const c of statuses) {
        const values = [a, b, c];
        const word = (xs: DevCheckStatus[]) => checksWord(xs.map((status) => ({ status })));
        const expected = values.includes("failed")
          ? "failed"
          : values.includes("queued") || values.includes("running")
            ? "running"
            : values.includes("passed")
              ? "passed"
              : "none";
        expect(word(values)).toBe(expected);
        expect(word([b, a, c, a, b])).toBe(expected);
      }
});
