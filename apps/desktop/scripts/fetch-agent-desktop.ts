/**
 * `bun apps/desktop/scripts/fetch-agent-desktop.ts <out dir> <target triple>` (.github/workflows/desktop.yml): the
 * pinned `agent-desktop` release archive for `target`, checked against `AGENT_DESKTOP_SHA256` (the one source of the
 * version and the hashes), unpacked into `<out dir>/agent-desktop[.exe]`, and on macOS its helper
 * `<out dir>/agent-desktop-macos-helper` (Electron bundles resources directly in `bin/`, next to the runner).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AGENT_DESKTOP_SHA256,
  type AgentDesktopTarget,
  agentDesktopUrl,
} from "../../../packages/adapters/src/machine-protocol";

const [outDir, targetArg] = process.argv.slice(2);
if (!outDir || !targetArg) throw new Error("usage: fetch-agent-desktop.ts <out dir> <target triple>");
if (!Object.hasOwn(AGENT_DESKTOP_SHA256, targetArg)) throw new Error(`no agent-desktop build for ${targetArg}`);
const target = targetArg as AgentDesktopTarget;
mkdirSync(outDir, { recursive: true });

const res = await fetch(agentDesktopUrl(target), { redirect: "follow" });
if (!res.ok) throw new Error(`agent-desktop ${target}: HTTP ${res.status}`);
const bytes = Buffer.from(await res.arrayBuffer());
const got = createHash("sha256").update(bytes).digest("hex");
if (got !== AGENT_DESKTOP_SHA256[target]) throw new Error(`agent-desktop ${target}: checksum ${got}`);

const dir = mkdtempSync(path.join(tmpdir(), "agent-desktop-"));
try {
  const archive = path.join(dir, "a.tar.gz");
  writeFileSync(archive, bytes);
  // Relative to `dir`: Git Bash's GNU tar on the Windows runners reads "C:\…" as a remote host.
  const tar = spawnSync("tar", ["-xzf", path.basename(archive)], { cwd: dir, stdio: "inherit" });
  if (tar.status !== 0) throw new Error(`agent-desktop ${target}: tar exited with ${tar.status}`);
  const exe = target.includes("windows") ? ".exe" : "";
  const files = [`agent-desktop${exe}`, ...(target.endsWith("apple-darwin") ? ["agent-desktop-macos-helper"] : [])];
  for (const file of files) {
    const out = path.join(outDir, file);
    copyFileSync(path.join(dir, file), out);
    chmodSync(out, 0o755);
    console.log(out);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
