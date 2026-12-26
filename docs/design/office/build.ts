// bun docs/design/office/build.ts
import { join } from "node:path";
import { extraIcons } from "../../../packages/ui/src/icons/extra";
import { sourceIcons } from "../../../packages/ui/src/icons/source";
import { team } from "./model";

const dir = import.meta.dir;
const web = join(dir, "../../../apps/web");
const data = async (path: string, type: string) =>
  `data:${type};base64,${(await Bun.file(join(web, path)).bytes()).toBase64()}`;
const font = async (name: string) => {
  const src = await data(
    `node_modules/@fontsource-variable/${name}/files/${name}-latin-wght-normal.woff2`,
    "font/woff2",
  );
  return `@font-face{font-family:${name};src:url("${src}");font-weight:100 900}`;
};
const icons = { ...extraIcons, ...sourceIcons };
const symbols = (
  [
    "approve",
    "grid",
    "list",
    "pause",
    "play",
    "replay",
    "chevronRight",
    "chevronLeft",
    "close",
    "clock",
    "waiting",
    "stageProgress",
    "check",
    "expand",
    "shrink",
    "code",
    "computer",
    "mail",
    "attach",
    "eye",
    "layers",
    "pointerTool",
    "textTool",
    "rectangle",
    "pen",
    "image",
  ] as const
)
  .map(
    (name) =>
      `<symbol id="i-${name}" viewBox="0 0 20 20">${icons[name]
        .map(
          ([tag, attrs]) =>
            `<${tag} ${Object.entries(attrs)
              .map(([k, v]) => `${k}="${v}"`)
              .join(" ")}/>`,
        )
        .join("")}</symbol>`,
  )
  .join("");
const avatars = await Promise.all(
  team.map(
    async ({ id }) =>
      `.face.${id}{background-image:url("${await data(`public/landing/${id}-turn.webp`, "image/webp")}")}`,
  ),
);
const build = await Bun.build({
  entrypoints: [join(dir, "office.ts")],
  target: "browser",
  format: "iife",
  minify: true,
});
if (!build.success || !build.outputs[0]) throw new AggregateError(build.logs);
const html = `<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Escritório · DougBot</title>
<style>
${await font("source-sans-3")}
${await font("jetbrains-mono")}
${avatars.join("\n")}
.brand{background-image:url("${await data("public/email/doug-mark-1.png", "image/png")}")}
${await Bun.file(join(dir, "office.css")).text()}
</style></head>
<body>
<svg aria-hidden="true" width="0" height="0" style="position:absolute">${symbols}</svg>
<main id="office"></main>
<script>${await build.outputs[0].text()}</script>
</body></html>`;
await Bun.write(join(dir, "dist/Escritorio.html"), html);
