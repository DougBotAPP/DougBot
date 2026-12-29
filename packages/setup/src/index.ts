import * as nodeModule from "node:module";
import { main } from "./cli";

// Enable Node.js on-disk V8 bytecode compile cache when available (Node >= 22.8) so repeated
// setup invocations avoid re-parsing the bundled CLI; ignore on older Node, Bun, or read-only fs.
try {
  (nodeModule as { enableCompileCache?: () => unknown }).enableCompileCache?.();
} catch {}

// exitCode, not process.exit(): a piped stdout gets flushed before the process ends.
main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
