import { expect, test } from "bun:test";
import type { EvidenceControl } from "../src/api/types";
import { defaultEvidencePeriod, evidenceGroups, evidencePeriodProblem } from "../src/lib/audit-evidence";

// docs/adr/doug-0152-auditable-ai-governance.md, part 3.

const control = (id: string, support: EvidenceControl["support"]): EvidenceControl => ({
  standard: "ISO/IEC 42001:2023",
  id,
  title: id,
  support,
  evidence: [],
  how: "",
  orgDuty: null,
  evidenced: false,
});

test("controls group by support, product first, empty groups left out", () => {
  const groups = evidenceGroups([
    control("A.2.3", "organization"),
    control("A.4.2", "product"),
    control("A.2.2", "organization"),
  ]);
  expect(groups.map((g) => [g.support, g.controls.map((c) => c.id)])).toEqual([
    ["product", ["A.4.2"]],
    ["organization", ["A.2.3", "A.2.2"]],
  ]);
});

test("the default period is the last twelve months up to today, and fits a pack", () => {
  const period = defaultEvidencePeriod(new Date("2026-12-08T15:00:00Z"));
  expect(period).toEqual({ from: "2025-12-09", to: "2026-12-08" });
  expect(evidencePeriodProblem(period, 397)).toBeNull();
});

test("a period must be whole, forward and short enough", () => {
  expect(evidencePeriodProblem({ from: "", to: "2026-01-01" }, 397)).toBe("missing");
  expect(evidencePeriodProblem({ from: "2026-02-01", to: "2026-01-01" }, 397)).toBe("invalid");
  expect(evidencePeriodProblem({ from: "2026-01-01", to: "2026-01-01" }, 397)).toBeNull();
  expect(evidencePeriodProblem({ from: "2025-01-01", to: "2026-03-01" }, 397)).toBe("too_long");
});
