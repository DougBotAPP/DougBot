import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { readDefaults } from "../harness/defaults";

test("empty screen fixtures retain collection fields from main and lazy API namespaces", () => {
  const { routes, fill } = readDefaults(resolve(import.meta.dir, "../../.."));
  for (const [path, field] of [
    ["threads", "threads"],
    ["channels/c/threads", "threads"],
    ["notifications", "items"],
    ["team-templates", "templates"],
  ] as const) {
    const route = routes.find((r) => r.method === "GET" && r.pattern.test(`/api/app/organizations/org/${path}`));
    if (!route) throw Error(path);
    expect(route.body).toMatchObject({ [field]: [] });
    expect(fill(route.type, {})).toMatchObject({ [field]: [] });
    const given = [{ id: "fixture" }];
    expect(fill(route.type, { [field]: given })).toMatchObject({ [field]: given });
  }
});
