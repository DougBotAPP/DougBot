import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The signed-in app's routes: app/(app), its layout (`AppStack`) and its pushed screens. */
export const APP = join(import.meta.dir, "..", "app", "(app)");

export const appLayout = () => readFileSync(join(APP, "_layout.tsx"), "utf8");

/** The options the layout gives the route `name` on one line (`<Stack.Screen name="…" options={…} />`), or null. */
export function screenOptionsOf(name: string, layout = appLayout()): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<Stack\\.Screen name="${escaped}" options=\\{(.+)\\} />`).exec(layout)?.[1] ?? null;
}
