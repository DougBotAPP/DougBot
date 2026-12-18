import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// without `logging`, Docker's json-file driver keeps a container's log whole, and the services that are rarely
// recreated (Postgres, the WhatsApp gateway) grow it for as long as they run.
const file = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, "../docker-compose.yml"), "utf8")) as {
  services: Record<string, { logging?: { driver?: string; options?: Record<string, string> } }>;
};

describe("docker-compose.yml logging", () => {
  test("every service rotates its log", () => {
    const names = Object.keys(file.services);
    expect(names.length).toBeGreaterThan(5);
    const without = names.filter((name) => !file.services[name]?.logging?.options?.["max-size"]);
    expect(without).toEqual([]);
  });

  test("every service keeps a bounded number of files, in the json-file driver", () => {
    for (const [name, service] of Object.entries(file.services)) {
      expect({ name, driver: service.logging?.driver }).toEqual({ name, driver: "json-file" });
      expect(service.logging?.options?.["max-file"]).toBeTruthy();
    }
  });
});
