import { describe, expect, test } from "bun:test";
import { ciJobs, ciTestRuns, covers, needsServer, notRun, readCi, readRepo, testFiles } from "./ci-tests";

/**
 * Every test file of the repository runs in some job of `.github/workflows/ci.yml`. A suite no job runs breaks unseen:
 * a shell glob of a folder's files once left out the suites of its subfolders, and two packages were in no job.
 */
describe("which test files CI runs", () => {
  const runs = ciTestRuns(readCi());
  const files = testFiles();

  test("every test file runs in a job (add its folder to one of ci.yml's)", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(notRun(files, runs)).toEqual([]);
  });

  test("a path given to bun test still holds a test file", () => {
    const empty = runs.flatMap((r) => r.paths).filter((p) => !files.some((f) => covers(p, f)));
    expect(empty).toEqual([]);
  });

  test("a test that needs a real PostgreSQL server runs in a job that has one", () => {
    const need = files.filter((f) => f !== "scripts/check-ci-tests.test.ts" && needsServer(readRepo(f)));
    expect(need.length).toBeGreaterThan(0);
    const onServer = runs.filter((r) => r.onServer);
    expect(notRun(need, onServer)).toEqual([]);
  });

  test("that server is the one docker-compose.yml runs", () => {
    const compose = Bun.YAML.parse(readRepo("docker-compose.yml")) as { services: { postgres: { image: string } } };
    const jobs = ciJobs(readCi());
    const names = [...new Set(runs.filter((r) => r.onServer).map((r) => r.job))];
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(jobs[name]?.services?.postgres?.image).toBe(compose.services.postgres.image);
  });

  test("a public repository's jobs never wait for, or run a stranger's code on, a runner of our own", () => {
    const runners = readCi()
      .split("\n")
      .filter((line) => /vars\.CI_RUNNER/.test(line));
    expect(runners.length).toBeGreaterThan(0);
    for (const line of runners) expect(line).toMatch(/\{\{ github\.event\.repository\.private && .*\|\| 'ubuntu-/);
  });

  test("the required check, CI result, waits for every job that runs tests", () => {
    const needs = [ciJobs(readCi()).done?.needs ?? []].flat();
    for (const { job } of runs) expect(needs).toContain(job);
  });
});

describe("reading ci.yml", () => {
  const yaml = `
jobs:
  backend:
    env:
      PATHS: >-
        packages/engine/test/*.test.ts packages/db
      OTHER: packages/live
    steps:
      - run: bun test --parallel --shard=1/8 $PATHS
  server:
    steps:
      - env:
          TEST_DATABASE_URL: postgres://x
        run: bun test packages/db/test/locks.test.ts
  apps:
    steps:
      - run: |
          # Only the apps whose code changed (packages/tokens changes none).
          paths=()
          if [ "$A" = true ]; then paths+=(apps/mobile/test); fi
          bun test --timeout 20000 "\${paths[@]}"
      - run: |
          bun test ./deploy/deploy.test.ts \\
            ./deploy
          bun scripts/other.ts
      - run: shellcheck deploy/*.sh
`;

  test("the paths handed to bun test: the variables it names, a step's folders, its files", () => {
    expect(ciTestRuns(yaml)).toEqual([
      { job: "backend", paths: ["packages/db", "packages/engine/test/*.test.ts"], onServer: false },
      { job: "server", paths: ["packages/db/test/locks.test.ts"], onServer: true },
      { job: "apps", paths: ["apps/mobile/test"], onServer: false },
      { job: "apps", paths: ["deploy", "deploy/deploy.test.ts"], onServer: false },
    ]);
  });

  test("a shell glob stays in its folder; a folder covers everything under it", () => {
    expect(covers("packages/engine/test/*.test.ts", "packages/engine/test/a.test.ts")).toBe(true);
    expect(covers("packages/engine/test/*.test.ts", "packages/engine/test/autonomy/a.test.ts")).toBe(false);
    expect(covers("packages/db", "packages/db/test/x.test.ts")).toBe(true);
    expect(covers("packages/db", "packages/dbx/test/x.test.ts")).toBe(false);
    expect(covers("deploy", "deploy/swas/atualizar.test.ts")).toBe(true);
  });
});
