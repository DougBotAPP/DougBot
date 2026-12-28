// Photographs every screen of `screens.mjs` in dark and light through the running harness (`harness/up.sh`), and
// with `--mocks` scores each against its mockup (SSIM, `ssim.py`). `--render-mocks` photographs the mockups themselves.
//
//   node harness/shoot-all.mjs --out shots                                  # every screen, both themes
//   node harness/shoot-all.mjs --out shots --only chat,grupo --themes dark  # some
//   node harness/shoot-all.mjs --render-mocks /path/to/phone.html --out mocks [--keys wslista,wssheet]
//   node harness/shoot-all.mjs --out shots --mocks mocks                     # and the SSIM table (shots/ssim.json)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCREENS, STEPS } from "./screens.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(`--${k}`);
  return i < 0 ? d : args[i + 1];
};
const out = resolve(opt("out", "shots"));
const web = opt("web", "http://localhost:8099");
const themes = opt("themes", "dark,light").split(",");
const only = opt("only", "").split(",").filter(Boolean);
const mocks = opt("mocks", "");
const renderMocks = opt("render-mocks", "");
const keysWanted = opt("keys", "").split(",").filter(Boolean);
mkdirSync(out, { recursive: true });

// One Chrome per call (`shoot.mjs`); the two themes run side by side.
const shoot = (theme, jobs, extra = []) =>
  new Promise((done) => {
    const child = spawn("node", [
      join(here, "shoot.mjs"),
      "--out",
      out,
      "--theme",
      theme,
      "--wait",
      "8000",
      ...extra,
      ...jobs,
    ]);
    let text = "";
    child.stdout.on("data", (d) => {
      text += d;
    });
    child.on("close", () => {
      for (const line of text.split("\n"))
        if (line.includes("eval:") || line.includes("drag:") || line.includes("errors(")) console.log(line);
      done();
    });
  });

if (renderMocks) {
  // The mockups in their own frame: `light=1` is their light theme; a screen's `mockQuery` is its mockup's own address
  // after `?s=` (a widget page, the edit state), saved under its `mock` name.
  const queryOf = new Map(SCREENS.filter((s) => s.mock).map((s) => [s.mock, s.mockQuery ?? s.mock]));
  const all = [...queryOf.keys()];
  const keys = keysWanted.length ? keysWanted : all;
  await Promise.all(
    themes.map((theme) =>
      shoot(
        theme,
        keys.map(
          (k) =>
            `${k}-${theme}=file://${resolve(renderMocks)}?s=${queryOf.get(k) ?? k}${theme === "light" ? "&light=1" : ""}`,
        ),
        ["--settle", "800"],
      ),
    ),
  );
  console.log(`mockups in ${out}`);
  process.exit(0);
}

const chosen = SCREENS.filter((s) => only.length === 0 || only.includes(s.name));
// One Chrome per theme: warm + plain + step + drag jobs all run in a single `--jobs-file` batch.
if (chosen.length > 0) {
  await Promise.all(
    themes.map(async (theme, themeIdx) => {
      const jobs = [{ name: "warm", url: `${web}/`, skipSave: themeIdx > 0 }];
      for (const s of chosen) {
        const job = { name: `${s.name}-${theme}`, url: `${web}${s.path}` };
        if (s.step) job.eval = s.step === "search" ? STEPS.search(s.words ?? "") : STEPS[s.step];
        if (s.drag) job.drag = s.drag;
        jobs.push(job);
      }
      const jobsFile = join(tmpdir(), `shoot-jobs-${process.pid}-${theme}-${Date.now()}.json`);
      writeFileSync(jobsFile, JSON.stringify(jobs));
      try {
        await shoot(theme, [], ["--jobs-file", jobsFile]);
      } finally {
        rmSync(jobsFile, { force: true });
      }
    }),
  );
}

if (mocks) {
  const entries = [];
  for (const s of chosen) {
    const against = s.mock ?? s.like;
    for (const theme of themes) {
      const shot = join(out, `${s.name}-${theme}.png`);
      const mock = join(resolve(mocks), `${against}-${theme}.png`);
      if (!existsSync(shot) || !existsSync(mock)) continue;
      entries.push({ screen: s.name, theme, against, mocked: Boolean(s.mock), shot, mock });
    }
  }
  let scores = [];
  if (entries.length > 0) {
    const r = spawnSync("python3", [join(here, "ssim.py"), "--batch"], {
      input: JSON.stringify(entries.map((e) => [e.shot, e.mock])),
      encoding: "utf8",
    });
    if (r.status === 0 && r.stdout.trim()) {
      try {
        scores = JSON.parse(r.stdout);
      } catch {}
    }
  }
  const table = entries.map((e, i) => ({
    screen: e.screen,
    theme: e.theme,
    against: e.against,
    mocked: e.mocked,
    ssim: typeof scores[i] === "number" ? scores[i] : null,
  }));
  writeFileSync(join(out, "ssim.json"), `${JSON.stringify(table, null, 2)}\n`);
  for (const row of table)
    console.log(
      `${`${row.screen}-${row.theme}`.padEnd(24)} ${row.mocked ? "vs" : "like"} ${row.against.padEnd(9)} ${row.ssim}`,
    );
}
console.log(`shots in ${out}`);
