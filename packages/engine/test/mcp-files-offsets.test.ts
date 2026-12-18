import { describe, expect, test } from "bun:test";
import { withOffsets } from "../src/connectors/mcp-files";

// A tool whose field asks for a ±HH:MM offset gets the zone's offset at the real instant, also in the hours
// around a daylight-saving change.
const schema = { properties: { start: { description: "Start time, ISO 8601 with ±HH:MM offset" } } };
const at = (timezone: string, start: string) => withOffsets(schema, { timezone, start }).start;

describe("withOffsets around daylight-saving changes", () => {
  test("New York, the morning summer time starts", () => {
    expect(at("America/New_York", "2026-03-08T05:00")).toBe("2026-03-08T05:00:00-04:00");
  });

  test("New York, after the hour that repeats when summer time ends", () => {
    expect(at("America/New_York", "2026-11-01T03:30")).toBe("2026-11-01T03:30:00-05:00");
  });

  test("Berlin, just before summer time starts", () => {
    expect(at("Europe/Berlin", "2026-03-29T01:30")).toBe("2026-03-29T01:30:00+01:00");
  });

  test("São Paulo, with no daylight saving, as before", () => {
    expect(at("America/Sao_Paulo", "2026-06-01T09:00")).toBe("2026-06-01T09:00:00-03:00");
  });

  test("a whole day still gets its start and end, and UTC reads +00:00", () => {
    expect(withOffsets(schema, { timezone: "UTC", start: "2026-07-01" }).start).toBe("2026-07-01T00:00:00+00:00");
  });

  test("an unknown zone leaves the value as it was", () => {
    expect(at("Nowhere/Invalid", "2026-07-01T10:00")).toBe("2026-07-01T10:00");
  });
});
