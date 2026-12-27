import AREAS from "./calibrate/dados/areas.json" with { type: "text" };
import CALIBRATION from "./calibrate/dados/calibracao.json" with { type: "text" };
import REFERENCES from "./calibrate/dados/referencias.json" with { type: "text" };
import PANEL from "./calibrate/modelo/painel.html" with { type: "text" };
import APPLY_PY from "./calibrate/scripts/aplicar.py" with { type: "text" };
import CALIBRATE_PY from "./calibrate/scripts/calibrar.py" with { type: "text" };
import ESTIMATE_PY from "./calibrate/scripts/estimar.py" with { type: "text" };
import GPU_M from "./calibrate/scripts/gpu_metal.m" with { type: "text" };
import LOCAL_AI_PY from "./calibrate/scripts/ia_local.py" with { type: "text" };
import MEASURE_PY from "./calibrate/scripts/medir.py" with { type: "text" };
import CORE_C from "./calibrate/scripts/nucleo.c" with { type: "text" };
import PANEL_PY from "./calibrate/scripts/painel.py" with { type: "text" };
import RECOMMEND_PY from "./calibrate/scripts/recomendar.py" with { type: "text" };

/**
 * The calibration scripts, data tables, and report template embedded for single-file runner bundles,
 * isolated in a lazy-loaded module so non-calibrating runners pay zero boot RAM/time for them.
 */
export const CALIBRATE_FILES: Record<string, string> = {
  "scripts/calibrar.py": CALIBRATE_PY,
  "scripts/medir.py": MEASURE_PY,
  "scripts/estimar.py": ESTIMATE_PY,
  "scripts/recomendar.py": RECOMMEND_PY,
  "scripts/ia_local.py": LOCAL_AI_PY,
  "scripts/painel.py": PANEL_PY,
  "scripts/aplicar.py": APPLY_PY,
  "scripts/nucleo.c": CORE_C,
  "scripts/gpu_metal.m": GPU_M,
  "dados/areas.json": String(AREAS),
  "dados/calibracao.json": String(CALIBRATION),
  "dados/referencias.json": String(REFERENCES),
  // Bun types an `.html` import as a page bundle; `type: "text"` makes it the file's text.
  "modelo/painel.html": String(PANEL as unknown),
};
