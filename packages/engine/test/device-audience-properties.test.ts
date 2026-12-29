import { expect, test } from "bun:test";
import { array, forAll, pick, tuple } from "../../ui/testing/property";
import { audienceAllows, type DeviceAudience, narrowsAudience } from "../src/devices";

const id = pick(["a", "b", "constructor", "__proto__"]);
const rule = tuple(pick(["everyone", "owner", "people"] as const), array(id), array(id));
test("on personal devices, narrowing cannot grant access even through a role", () => {
  forAll(
    tuple(rule, rule, id, array(id), id),
    ([before, after, userId, roleIds, owner]) => {
      const parse = ([mode, userIds, roleIds]: typeof before): DeviceAudience => ({ mode, userIds, roleIds });
      const from = parse(before),
        to = parse(after);
      const person = { userId, roleIds };
      expect(audienceAllows(to, owner, { userId: owner, roleIds: [] })).toBe(true);
      if (narrowsAudience(from, to) && audienceAllows(to, owner, person)) {
        expect(audienceAllows(from, owner, person)).toBe(true);
      }
    },
    { runs: 2000 },
  );
});

test("counterexample for ownerless workspace devices: owner mode admits the workspace", () => {
  const from: DeviceAudience = { mode: "people", userIds: ["a"], roleIds: [] };
  const to: DeviceAudience = { mode: "owner", userIds: [], roleIds: [] };
  const person = { userId: "b", roleIds: [] };
  expect(narrowsAudience(from, to)).toBe(true);
  expect(audienceAllows(from, null, person, true)).toBe(false);
  expect(audienceAllows(to, null, person, true)).toBe(true);
  expect(audienceAllows(to, null, person, false)).toBe(false);
});
