import { afterAll, mock } from "bun:test";

/**
 * `mock.module` for one test file only. Bun keeps a module's mock for the rest of the process, and every web test file
 * runs in one (`bun test apps/web`): a file that stood in for the slide editor left every later file drawing the
 * stand-in, which passed alone and failed together. The real exports are kept before the mock and put back after the
 * file's last test. `path` is read from this folder (apps/web/test), as the files that call it write it, or an alias.
 */
export async function mockForFile(path: string, factory: () => Record<string, unknown>) {
  const real = { ...((await import(path)) as Record<string, unknown>) };
  mock.module(path, factory);
  afterAll(() => {
    mock.module(path, () => real);
  });
}
