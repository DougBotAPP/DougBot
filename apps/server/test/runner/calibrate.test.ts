import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CALIBRATION_RESULT_MAX, type CalibrationLimits } from "@dougbot/adapters/machine-protocol";
import { Calibrator, type CalibratorOptions, findPython, readResult, writeScripts } from "../../runner/calibrate";
import { handleRequest } from "../../runner/handlers";
import { removeDirs, tempDir, waitFor } from "./helpers";

const dirs: string[] = [];
const calibrators: Calibrator[] = [];
afterEach(() => {
  for (const c of calibrators.splice(0)) c.stop();
  removeDirs(dirs);
});

const NOW = new Date("2026-11-27T12:00:00Z");

/** A measurement that runs `script` with /bin/sh in place of Python and the scripts. */
function make(script: string, over: Partial<CalibratorOptions> = {}) {
  const home = tempDir("calibrate-");
  dirs.push(home);
  const file = path.join(home, "measure.sh");
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const applied: CalibrationLimits[] = [];
  const calibrator = new Calibrator({
    home,
    log: () => {},
    applyLimits: (limits) => {
      applied.push(limits);
      return { maxConcurrentTasks: 3, brainMaxProcesses: 1 };
    },
    platform: "darwin",
    uid: 501,
    env: { PATH: "/usr/bin:/bin", HOME: home },
    command: (scripts, area, mode) => ({ file: "/bin/sh", args: [file, scripts, area, mode] }),
    now: () => NOW,
    ...over,
  });
  calibrators.push(calibrator);
  return { calibrator, home, applied };
}

const WRITES_RESULT = `printf '{"esquema":1,"area":"%s","areas":{},"fontes":[1,2]}' "$2" > "$CALIBRAR_MAC_HOME/recomendacao.json"`;

test("a measurement runs the scripts with the area and length asked, then answers their recommendation", async () => {
  const { calibrator, home } = make(`test -f "$1/scripts/calibrar.py" || exit 9\n${WRITES_RESULT}`);
  const started = calibrator.handle({
    action: "start",
    calibrationId: "c1",
    area: "video",
    mode: "rapido",
  }).calibration;
  expect(started).toEqual({ id: "c1", state: "running", area: "video", mode: "rapido", startedAt: NOW.toISOString() });
  // One at a time: a second start answers the one under way.
  expect(calibrator.handle({ action: "start", calibrationId: "c2", area: "audio" }).calibration?.area).toBe("video");
  await waitFor(() => calibrator.state()?.state === "done");
  expect(calibrator.state()?.result).toEqual({ esquema: 1, area: "video", areas: {}, fontes: [1, 2] });
  // The measurements stay in the runner's home, where the scripts find the last one again.
  expect(existsSync(path.join(home, "calibrate", "data", "recomendacao.json"))).toBe(true);
});

test("a request names an area and a length from the lists: anything else starts nothing", () => {
  const { calibrator } = make("exit 0");
  expect(calibrator.handle({ action: "start", calibrationId: "c1", area: "; rm -rf ~" }).calibration).toBeNull();
  expect(calibrator.handle({ action: "start", calibrationId: "$(id)", area: "video" }).calibration).toBeNull();
  // An unknown length is the standard one.
  expect(
    calibrator.handle({ action: "start", calibrationId: "c1", area: "codigo", mode: "--sem-rede" }).calibration?.mode,
  ).toBe("padrao");
});

test("a failing measurement ends failed with its last line; one that leaves nothing, failed too", async () => {
  const bad = make("echo 'medindo'; echo 'Esta skill só mede computadores com macOS.' >&2; exit 1");
  bad.calibrator.start("c1", "video", "padrao");
  await waitFor(() => bad.calibrator.state()?.state === "failed");
  expect(bad.calibrator.state()?.message).toBe("Esta skill só mede computadores com macOS.");

  const empty = make("exit 0");
  empty.calibrator.start("c1", "video", "padrao");
  await waitFor(() => empty.calibrator.state()?.state === "failed");
  expect(empty.calibrator.state()?.message).toBe("The measurement left no recommendation");
});

test("calibration failures keep the last diagnostic independently of progress, line endings and output volume", async () => {
  for (const size of [1, 4000, 8000]) {
    const progress = `printf '%${size}s\\n' '.'`;
    const error = "printf 'retry\\r\\nfalha na medição\\r\\n  ' >&2";
    for (const commands of [
      [progress, error],
      [error, progress],
    ]) {
      const { calibrator } = make(`${commands.join("; ")}; exit 9`);
      calibrator.start("c1", "video", "padrao");
      await waitFor(() => calibrator.state()?.state === "failed");
      expect(calibrator.state()?.message).toBe("falha na medição");
    }
  }
});

test("a measurement past its time is stopped as too_long; a canceled one stops", async () => {
  const slow = make("sleep 30", { runMs: () => 100 });
  slow.calibrator.start("c1", "video", "completo");
  await waitFor(() => slow.calibrator.state()?.state === "failed");
  expect(slow.calibrator.state()?.cause).toBe("too_long");

  const stopped = make("sleep 30");
  stopped.calibrator.start("c1", "video", "padrao");
  expect(stopped.calibrator.handle({ action: "cancel" }).calibration?.state).toBe("canceled");
});

test("only a Mac measures, and never as root; without a Python it says tools_missing", () => {
  expect(make("exit 0", { platform: "linux" }).calibrator.start("c1", "video", "padrao").state).toBe("unsupported");
  expect(make("exit 0", { uid: 0 }).calibrator.start("c1", "video", "padrao").state).toBe("unsupported");
  const none = make("exit 0", { command: undefined, python: () => null });
  expect(none.calibrator.start("c1", "video", "padrao")).toMatchObject({ state: "failed", cause: "tools_missing" });
});

test("apply sets a level's limits and answers what they were; limits out of bounds set nothing", () => {
  const { calibrator, applied } = make("exit 0");
  const limits = { maxConcurrentTasks: 4, brainMaxProcesses: 2 };
  expect(calibrator.handle({ action: "apply", limits }).limits).toEqual({
    before: { maxConcurrentTasks: 3, brainMaxProcesses: 1 },
    after: limits,
  });
  expect(calibrator.handle({ action: "apply", limits: { maxConcurrentTasks: 50, brainMaxProcesses: 2 } }).limits).toBe(
    undefined,
  );
  expect(calibrator.handle({ action: "apply", limits: { maxConcurrentTasks: 2.5, brainMaxProcesses: 1 } }).limits).toBe(
    undefined,
  );
  expect(applied).toEqual([limits]);
});

test("the scripts are written once per version, with their data and programs where they read them", () => {
  const root = tempDir("calibrate-files-");
  dirs.push(root);
  const dir = writeScripts(root);
  expect(writeScripts(root)).toBe(dir);
  for (const name of [
    "scripts/calibrar.py",
    "scripts/nucleo.c",
    "scripts/gpu_metal.m",
    "dados/areas.json",
    "modelo/painel.html",
  ])
    expect(existsSync(path.join(dir, name))).toBe(true);
  // The areas the server names are the scripts' own.
  const areas = JSON.parse(readFileSync(path.join(dir, "dados/areas.json"), "utf8")).areas.map(
    (a: { id: string }) => a.id,
  );
  expect(areas).toEqual(["video", "design", "audio", "texto", "codigo", "ia_local", "pesquisa"]);
  expect(writeScripts(root, { "scripts/x.py": "print(1)" })).not.toBe(dir);
});

test("macOS's python3 stub is used only with Apple's command line tools; another python3 on the PATH first", () => {
  const exists = (f: string) => f === "/usr/bin/python3" || f === "/opt/homebrew/bin/python3";
  expect(findPython({ PATH: "/usr/bin:/opt/homebrew/bin" }, exists, () => null)).toBe("/opt/homebrew/bin/python3");
  expect(findPython({ PATH: "/usr/bin:/bin" }, exists, () => null)).toBeNull();
  expect(findPython({ PATH: "/usr/bin:/bin" }, exists, () => "/Library/Developer/CommandLineTools")).toBe(
    "/usr/bin/python3",
  );
});

test("a recommendation too large drops the published sources first", () => {
  const root = tempDir("calibrate-result-");
  dirs.push(root);
  const file = path.join(root, "r.json");
  writeFileSync(file, JSON.stringify({ areas: {}, fontes: "x".repeat(CALIBRATION_RESULT_MAX) }));
  expect(readResult(file)).toEqual({ areas: {} });
  writeFileSync(file, JSON.stringify({ areas: "x".repeat(CALIBRATION_RESULT_MAX) }));
  expect(readResult(file)).toBeNull();
  writeFileSync(file, "not json");
  expect(readResult(file)).toBeNull();
});

test("in system mode root answers unsupported: it measures nobody's work", async () => {
  const reply = await handleRequest(
    // biome-ignore lint/suspicious/noExplicitAny: only the fields this op reads
    { systemMode: () => true, calibrate: () => ({ calibration: null }) } as any,
    { op: "machine.calibrate", action: "start", calibrationId: "c1", area: "video", mode: "padrao" },
    { signal: new AbortController().signal, output: () => {} },
  );
  expect(reply).toMatchObject({ calibration: { state: "unsupported", area: "video" } });
});

const HAS_PYTHON = spawnSync("python3", ["--version"]).status === 0;
const CALIBRATE_SCRIPTS = path.join(import.meta.dir, "..", "..", "runner", "calibrate", "scripts");

test.if(HAS_PYTHON)(
  "calibration Python scripts: dedupe + metadata probe, tiled 64 KiB text, lru_cache, and lazy JSON scan",
  () => {
    const py = `
import itertools, json, os, shutil, sys, tempfile, zlib
sys.path.insert(0, ${JSON.stringify(CALIBRATE_SCRIPTS)})
import ia_local, medir, calibrar

# 1. ia_local: _dedupe_pythons collapses symlinks to the same interpreter
d = tempfile.mkdtemp(prefix="cal-py-test-")
try:
    sym = os.path.join(d, "py-link")
    os.symlink(sys.executable, sym)
    deduped = ia_local._dedupe_pythons([None, "/nonexistent/py", sym, sys.executable])
    assert deduped == [sym], f"expected [sym], got {deduped}"

    # Fake mlx_lm with dist-info metadata whose __init__.py raises if imported!
    pkg_meta = os.path.join(d, "site-meta")
    os.makedirs(os.path.join(pkg_meta, "mlx_lm"))
    open(os.path.join(pkg_meta, "mlx_lm", "__init__.py"), "w").write("raise RuntimeError('must not import mlx_lm')\\n")
    os.makedirs(os.path.join(pkg_meta, "mlx_lm-0.24.1.dist-info"))
    open(os.path.join(pkg_meta, "mlx_lm-0.24.1.dist-info", "METADATA"), "w").write("Metadata-Version: 2.1\\nName: mlx-lm\\nVersion: 0.24.1\\n")
    os.makedirs(os.path.join(pkg_meta, "mlx_whisper"))
    open(os.path.join(pkg_meta, "mlx_whisper", "__init__.py"), "w").write("raise RuntimeError('must not import mlx_whisper')\\n")
    old_pp = os.environ.get("PYTHONPATH")
    os.environ["PYTHONPATH"] = pkg_meta
    orig_ollama = ia_local.modelos_ollama
    ia_local.modelos_ollama = lambda: (None, [])
    try:
        det = ia_local.detectar(python=sym)
        assert det["mlx_lm"]["python"] == sym and det["mlx_lm"]["versao"] == "0.24.1", det
        assert det["mlx_whisper"]["python"] is not None, det
        assert ia_local.python_com_mlx(sym) == (sym, "0.24.1")
        assert ia_local.python_com_whisper(sym) == sym
    finally:
        ia_local.modelos_ollama = orig_ollama
        if old_pp is None: os.environ.pop("PYTHONPATH", None)
        else: os.environ["PYTHONPATH"] = old_pp

    # Fallback: mlx_lm without dist-info imports mlx_lm.__version__
    pkg_nometa = os.path.join(d, "site-nometa")
    os.makedirs(os.path.join(pkg_nometa, "mlx_lm"))
    open(os.path.join(pkg_nometa, "mlx_lm", "__init__.py"), "w").write("__version__ = '0.9.9'\\n")
    os.environ["PYTHONPATH"] = pkg_nometa
    try:
        assert ia_local.python_com_mlx(sym) == (sym, "0.9.9")
    finally:
        if old_pp is None: os.environ.pop("PYTHONPATH", None)
        else: os.environ["PYTHONPATH"] = old_pp

    # 2. medir: tiled 64 KiB _texto_compressivel maintains length, determinism, and ~2.36x zlib ratio
    buf = medir._texto_compressivel(6 * medir.MIB)
    assert len(buf) == 6 * medir.MIB
    assert buf == medir._texto_compressivel(6 * medir.MIB)
    ratio = len(buf) / len(zlib.compress(buf, 6))
    assert 2.2 <= ratio <= 2.6, f"unexpected zlib ratio: {ratio}"

    # tem_ferramentas_dev is lru_cached (only 1 executar call across 3 invocations)
    orig_exec = medir.executar
    calls = []
    def mock_exec(cmd, timeout=60, ambiente=None):
        calls.append(cmd)
        if cmd[0] == "xcode-select":
            return (0, d + "\\n", "")
        if cmd[0] == "sysctl":
            return (0, "hw.model: Mac15,6\\nmachdep.cpu.brand_string: Apple M3 Pro\\nhw.optional.arm64: 1\\nhw.memsize: 19327352832\\nhw.physicalcpu: 12\\nhw.logicalcpu: 12\\nhw.nperflevels: 2\\nhw.perflevel0.name: Performance\\nhw.perflevel0.physicalcpu: 6\\nhw.perflevel1.name: Efficiency\\nhw.perflevel1.physicalcpu: 6\\n", "")
        if cmd[0] == "sw_vers":
            return (0, "24A335\\n", "")
        if cmd[0] == "system_profiler":
            return (0, '{"SPDisplaysDataType":[{"sppci_model":"Apple M3 Pro","sppci_cores":"18"}]}', "")
        if cmd[0] == "pmset":
            return (0, "Now drawing from 'AC Power'\\n powermode 0\\nCPU_Speed_Limit = 100\\n", "")
        return (1, "", "")
    medir.executar = mock_exec
    medir.tem_ferramentas_dev.cache_clear()
    try:
        medir.tem_ferramentas_dev()
        medir.tem_ferramentas_dev()
        medir.tem_ferramentas_dev()
        assert len([c for c in calls if c[0] == "xcode-select"]) == 1, calls
        calls.clear()
        sis = medir.medir_sistema()
        assert sis["modelo"] == "Mac15,6" and sis["cpu"]["nucleos_rapidos"] == 6 and len(sis["cpu"]["niveis"]) == 2
        assert len([c for c in calls if c[0] == "sysctl"]) == 1, calls
        eng = medir.medir_energia()
        assert eng["fonte"] == "tomada" and eng["limite_velocidade_cpu_pct"] == 100
    finally:
        medir.executar = orig_exec
        medir.tem_ferramentas_dev.cache_clear()

    # 3. calibrar: lazy iter_medicoes parses only 2 JSON files across 60 stored runs
    med_dir = os.path.join(d, "medicoes")
    os.makedirs(med_dir)
    for i in range(60):
        m = {
            "esquema": 2,
            "quando": f"2026-10-{(i // 24) + 1:02d}T{i % 24:02d}:00:00+00:00",
            "rotulo": f"r{i}",
            "sistema": {"modelo": "Mac15,6", "chip": "Apple M3 Pro", "memoria_bytes": 18 * 1024**3, "memoria_gib": 18.0, "cpu": {"nucleos": 12, "nucleos_rapidos": 6}},
            "energia": {"fonte": "tomada", "modo_agora": "pouca_energia" if i == 58 else "automatico"},
            "cpu": {"escala": [{"threads": 1, "fp": {"valor": 100.0}, "inteiro": {"valor": 500.0}}]},
        }
        p = os.path.join(med_dir, f"2026-10-{(i // 24) + 1:02d}_{i % 24:02d}0000.json")
        with open(p, "w") as f:
            json.dump(m, f)
        os.utime(p, (1700000000 + i * 60, 1700000000 + i * 60))
    orig_dir, orig_ler = calibrar.PASTA_MEDICOES, calibrar.ler_json
    parses = []
    def counting_ler(c, padrao=None):
        parses.append(c)
        return orig_ler(c, padrao)
    calibrar.PASTA_MEDICOES = med_dir
    calibrar.ler_json = counting_ler
    try:
        it = calibrar.iter_medicoes()
        vistas = []
        c, m = next((x for x in it if (vistas.append(x) or True) and calibrar.tem_medidas(x[1])), (None, None))
        other = calibrar.outra_medicao(m, c, medicoes=itertools.chain(vistas, it))
        assert other is not None and other["rotulo"] == "r58"
        assert len(parses) == 2, f"expected 2 JSON parses, got {len(parses)}"
    finally:
        calibrar.PASTA_MEDICOES = orig_dir
        calibrar.ler_json = orig_ler
finally:
    shutil.rmtree(d, ignore_errors=True)
print("OK")
`;
    const run = spawnSync("python3", ["-c", py], { encoding: "utf8", timeout: 30_000 });
    if (run.status !== 0) {
      throw new Error(`Python calibration test failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
    }
    expect(run.stdout.trim()).toBe("OK");
  },
);
