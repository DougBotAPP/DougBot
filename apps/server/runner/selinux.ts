import { readFileSync } from "node:fs";
import { BOX_ENV } from "./box-plan";

const ENFORCE = "/sys/fs/selinux/enforce";

function enforceFile(): string | null {
  try {
    return readFileSync(ENFORCE, "utf8");
  } catch {
    return null;
  }
}

/**
 * The environment the box is decided in (docs/adr/doug-0108-contained-runner-everywhere.md). Under SELinux enforcing
 * (Fedora's and AlmaLinux's default) pasta is refused the socket the box's launcher speaks to the runner through: the
 * runner inside reads its end as `stop` and ends at once. So no box there, and the log says why.
 */
export function boxEnv(
  log: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  enforce: string | null = enforceFile(),
): NodeJS.ProcessEnv {
  if (enforce?.trim() !== "1") return env;
  log("box: SELinux is enforcing here, and the box's launcher can't reach the runner through pasta under it");
  return { ...env, [BOX_ENV]: "off" };
}
