/**
 * `bun run doctor:documents`: which converters this machine has for a PDF sent as a design piece's
 * slides (docs/adr/doug-0010-design-review.md, addendum 2026-12-20), and what to install for the ones it lacks.
 * Reads the same settings the server does (`DOCUMENT_PAGES`, `PDFTOPPM_PATH`, ...). With `--try <file>` it converts
 * that file and says how many pages came out. Exit 1 when PDFs cannot be converted.
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { createDocumentPages, documentStatusLines } from "../packages/adapters/src/document-pages";

const pages = createDocumentPages();
if (!pages) {
  console.log(documentStatusLines({ enabled: false, pdf: null, tools: [], hints: [] }).join("\n"));
  process.exit(0);
}
const status = pages.status();
console.log(documentStatusLines(status).join("\n"));

const at = process.argv.indexOf("--try");
const file = at >= 0 ? process.argv[at + 1] : undefined;
if (file) {
  const started = Date.now();
  try {
    const result = await pages.convert(new Uint8Array(await readFile(file)), basename(file), { maxPages: 60 });
    console.log(`\n${basename(file)}: ${result.length} page(s) in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  } catch (error) {
    console.log(`\n${basename(file)}: ${(error as Error).message}`);
    process.exit(1);
  }
}
process.exit(status.pdf ? 0 : 1);
