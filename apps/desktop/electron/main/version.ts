/** The app's version: set from Electron at start, read from the package's own `package.json` where there is none (the tests). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appRoot } from "./paths";

let version: string | null = null;

export function setAppVersion(next: string | null): void {
  version = next;
}

export function appVersion(): string {
  if (version) return version;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(appRoot(), "package.json"), "utf8"));
    const read = (parsed as { version?: unknown }).version;
    if (typeof read === "string") {
      if (read) version = read;
      return read;
    }
  } catch {
    // No package.json beside the code.
  }
  version = "0.0.0";
  return version;
}
