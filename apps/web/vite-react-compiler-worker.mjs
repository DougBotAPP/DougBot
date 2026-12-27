import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import * as babel from "@babel/core";

if (!parentPort) throw new Error("vite-react-compiler-worker must run inside a worker thread");

const require = createRequire(import.meta.url);
const reactCompilerPluginPath = require.resolve("babel-plugin-react-compiler");
const reactCompilerItem = babel.createConfigItem([reactCompilerPluginPath, {}], { type: "plugin" });

function parserPluginsFor(id) {
  if (/\.tsx(?:$|\?)/.test(id)) return ["typescript", "jsx"];
  if (/\.ts(?:$|\?)/.test(id)) return ["typescript"];
  if (/\.jsx(?:$|\?)/.test(id)) return ["jsx"];
  return [];
}

parentPort.on("message", async (msg) => {
  const { id, code, filename, sourceMap } = msg;
  try {
    const result = await babel.transformAsync(code, {
      babelrc: false,
      configFile: false,
      inputSourceMap: false,
      sourceMaps: sourceMap,
      filename,
      parserOpts: {
        sourceType: "module",
        allowAwaitOutsideFunction: true,
        plugins: parserPluginsFor(filename),
      },
      plugins: [reactCompilerItem],
    });
    parentPort.postMessage({
      id,
      ok: true,
      code: result?.code ?? null,
      map: sourceMap ? (result?.map ?? null) : null,
    });
  } catch (err) {
    const e = err && typeof err === "object" ? err : {};
    parentPort.postMessage({
      id,
      ok: false,
      error: {
        message: err instanceof Error ? err.message : String(err),
        loc: e.loc,
        pos: e.pos,
        code: e.code,
        reasonCode: e.reasonCode,
      },
    });
  }
});
