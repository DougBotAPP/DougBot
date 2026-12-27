#!/usr/bin/env bash
# Exercise the installed Codex app-server without user configuration, a provider login or a model call.
set -euo pipefail
cd "$(dirname "$0")/.."
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
env -i HOME="$home" CODEX_HOME="$home" PATH="$PATH" bun --no-env-file -e '
import assert from "node:assert/strict";
import { CodexAppServers } from "./runner/brain-codex-app";
const runs = new Map();
const app = new CodexAppServers({ runs, idleMs: 1500 });
const cwd = process.env.HOME;
const agent = crypto.randomUUID();
const session = crypto.randomUUID();
const warm = () => app.prewarm(agent, session, cwd, { runnerHome: cwd });
try {
  const start = warm();
  assert.equal(await warm(), "busy");
  assert.equal(await start, "started");
  assert.equal(await warm(), "warm");
  assert.equal(await app.prewarm(crypto.randomUUID(), crypto.randomUUID(), cwd, {}), "busy");
  assert.equal(app.size, 1);
  assert.equal(runs.size, 0);
  const threads = await app.process(agent, session).request("thread/loaded/list", {}, 1000);
  assert.deepEqual(threads.data, []);
  await Bun.sleep(1800);
  assert.equal(app.size, 0);
  assert.equal(runs.size, 0);
  console.log("Codex prewarm passed");
} finally {
  app.close();
}
'
