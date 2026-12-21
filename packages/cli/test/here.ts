import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Io, run } from "../src/run";

/** A home of its own for each test: no test reads or writes the person's. */
export const tempHome = () => realpathSync(mkdtempSync(join(tmpdir(), "doug-")));
export const gone = (dir: string) => rmSync(dir, { recursive: true, force: true });

export interface Said {
  exit: number;
  out: string;
  err: string;
}

/** `doug …` run in this process, with no terminal, as a script or another AI runs it. */
export async function doug(argv: string[], o: Partial<Pick<Io, "env" | "cwd" | "fetch">> = {}): Promise<Said> {
  const out: string[] = [];
  const err: string[] = [];
  const into = (said: string[]) => ({ write: (text: string) => said.push(text), isTTY: false }) as never;
  const exit = await run({
    argv,
    cwd: o.cwd ?? tmpdir(),
    env: { DOUGBOT_LANG: "en", ...o.env },
    stdin: { isTTY: false } as never,
    stdout: into(out),
    stderr: into(err),
    fetch: o.fetch ?? (() => Promise.reject(new Error("no network"))),
  });
  return { exit, out: out.join(""), err: err.join("") };
}
