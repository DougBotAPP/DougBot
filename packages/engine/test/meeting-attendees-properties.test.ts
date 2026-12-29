import { expect, test } from "bun:test";
import { autoJoinDecisionFor, googleEventToExternal, normalizeAttendeeEmails } from "../src/meetings-hub";

test("calendar guests are distinct before the cap and repeated addresses cannot turn a one-on-one into a group", () => {
  const self = { email: "me@acme.test", memberEmails: new Set(["me@acme.test"]) };
  for (const n of [1, 2, 49, 50, 51, 100])
    for (const external of [false, true]) {
      const guest = external ? "ada@outside.test" : "ada@acme.test";
      const addresses = Array.from({ length: n }, (_, i) => (i % 2 ? guest.toUpperCase() : guest));
      const fields = { start: { dateTime: "2028-02-29T09:00:00Z" }, end: { dateTime: "2028-02-29T10:00:00Z" } };
      const raw = [self.email, ...addresses, "last@acme.test"];
      const mapped = googleEventToExternal({ ...fields, attendees: raw.map((email) => ({ email })) });
      expect(mapped?.attendees.map((a) => a.email)).toEqual([self.email, guest, "last@acme.test"]);
      expect(normalizeAttendeeEmails(raw)).toEqual([self.email, guest, "last@acme.test"]);
      for (const autoJoinMode of ["manual", "ask_before", "auto_external", "auto_all"] as const)
        for (const autoJoinOverride of ["inherit", "always", "never"]) {
          const rules = {
            autoJoinMode,
            followUpDays: 1,
            skipPrivate: true,
            skipOneOnOne: true,
            leadMinutes: 1,
            defaultChannelId: null,
          };
          const event = {
            urlHash: "h",
            platform: "google_meet",
            autoJoinOverride,
            isPrivate: false,
            attendees: [self.email, ...addresses].map((email) => ({ email, name: null })),
          };
          const result = autoJoinDecisionFor(event, rules, self);
          expect(result.reason).toBe(
            autoJoinOverride === "inherit"
              ? "one_on_one"
              : autoJoinOverride === "never"
                ? "override_never"
                : "override_always",
          );
          expect(result.willAutoJoin).toBe(autoJoinOverride === "always");
          expect(autoJoinDecisionFor({ ...event, urlHash: null }, rules, self).decision).toBe("skip");
        }
    }
});
