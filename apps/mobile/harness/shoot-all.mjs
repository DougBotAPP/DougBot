// Photographs every screen of `screens.mjs` in dark and light through the running harness (`harness/up.sh`), and
// with `--mocks` scores each against its mockup (SSIM, `ssim.py`). `--render-mocks` photographs the mockups themselves.
//
//   node harness/shoot-all.mjs --out shots                                  # every screen, both themes
//   node harness/shoot-all.mjs --out shots --only chat,grupo --themes dark  # some
//   node harness/shoot-all.mjs --render-mocks /path/to/phone.html --out mocks [--keys wslista,wssheet]
//   node harness/shoot-all.mjs --out shots --mocks mocks                     # and the SSIM table (shots/ssim.json)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
// A first visit warms the bundle, so the first real photo isn't of the splash.
await shoot(themes[0], [`warm=${web}/`]);
await Promise.all(
  themes.map(async (theme) => {
    const plain = chosen.filter((s) => !s.step && !s.drag).map((s) => `${s.name}-${theme}=${web}${s.path}`);
    if (plain.length) await shoot(theme, plain);
    for (const s of chosen.filter((x) => x.step)) {
      const step = s.step === "search" ? STEPS.search(s.words ?? "") : STEPS[s.step];
      await shoot(theme, [`${s.name}-${theme}=${web}${s.path}`], ["--eval", step]);
    }
    for (const s of chosen.filter((x) => x.drag))
      await shoot(theme, [`${s.name}-${theme}=${web}${s.path}`], ["--drag", s.drag]);
  }),
);

if (mocks) {
  const table = [];
  for (const s of chosen) {
    const against = s.mock ?? s.like;
    for (const theme of themes) {
      const shot = join(out, `${s.name}-${theme}.png`);
      const mock = join(resolve(mocks), `${against}-${theme}.png`);
      if (!existsSync(shot) || !existsSync(mock)) continue;
      const r = spawnSync("python3", [join(here, "ssim.py"), shot, mock], { encoding: "utf8" });
      table.push({ screen: s.name, theme, against, mocked: Boolean(s.mock), ssim: Number(r.stdout.trim()) || null });
    }
  }
  writeFileSync(join(out, "ssim.json"), `${JSON.stringify(table, null, 2)}\n`);
  for (const row of table)
    console.log(
      `${`${row.screen}-${row.theme}`.padEnd(24)} ${row.mocked ? "vs" : "like"} ${row.against.padEnd(9)} ${row.ssim}`,
    );
}
console.log(`shots in ${out}`);
