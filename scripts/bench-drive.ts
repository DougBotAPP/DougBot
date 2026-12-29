/** Run on each revision with the same Bun version. Keep absolute time out of CI assertions. */
import { folderRows } from "../packages/client/src/lib/drive-folders";

for (const roots of [100, 2000]) {
  const folders = Array.from({ length: 2000 }, (_, i) => ({
    id: String(i).padStart(36, "0"),
    parentId: i < roots ? null : String(i % roots).padStart(36, "0"),
    name: `Projeto ${i}`,
  })).sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
  const times = [];
  for (let i = -4; i < 15; i++) {
    const start = performance.now();
    const rows = folderRows(folders, "pt-BR");
    const ms = performance.now() - start;
    if (rows.length !== folders.length) throw new Error("Incomplete tree");
    if (i >= 0) times.push(ms);
  }
  console.log({ folders: folders.length, roots, medianMs: times.sort((a, b) => a - b)[7] });
}
