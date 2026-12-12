import { describe, expect, test } from "bun:test";
import type { AgentAccess, GovernanceAgentLevel, WorkspaceGuardrailsConfig } from "../src/api/types";
import { inputFromAccess } from "../src/lib/access-levels";
import { describeReviewScope, operationalStatusGroup } from "../src/lib/ai-governance";
import {
  activeGuardrailPoliciesCount,
  canOpenGovernance,
  DLP_DETECTOR_IDS,
  DLP_MODES,
  DLP_SCOPES,
  DOMAIN_POLICY_MODES,
  formatListLines,
  isWorkspacePaused,
  MANDATORY_APPROVAL_CATEGORIES,
  neverAskAgentsCount,
  overrideAgentsCount,
  parseListLines,
} from "../src/lib/governance";

/* Settings › Governance (docs/adr/doug-0136-guardrails-and-governance.md): what the web and the phone share. */

const off = (): WorkspaceGuardrailsConfig => ({
  pause: { autonomy: false, allAgents: false, agentIds: [], reason: null, updatedAt: null, updatedByUserId: null },
  domains: { mode: "off", list: [] },
  outbound: { emailDomainsMode: "off", emailDomains: [], whatsappMode: "off", whatsappNumbers: [] },
  requireApproval: { categories: [], tools: [], overrideNeverAsk: false, codeExecScope: "all" },
  dlp: {
    mode: "off",
    detectors: { cpf: true, cnpj: true, creditCard: true, email: false, phoneBr: false, pixKey: false },
    customTerms: [],
    scope: "outbound",
  },
});

const org = (permissions: string[]) => ({ role: "member" as const, permissions });

describe("who opens Governance", () => {
  test("who configures, manages agents, reads the audit or approves", () => {
    for (const key of ["configure", "manage_agents", "view_audit", "approve_actions"])
      expect({ key, open: canOpenGovernance(org([key])) }).toEqual({ key, open: true });
  });

  test("a member with none of them, or no membership, doesn't", () => {
    expect(canOpenGovernance(org(["read", "post", "talk_to_agents"]))).toBe(false);
    expect(canOpenGovernance(org([]))).toBe(false);
    expect(canOpenGovernance(null)).toBe(false);
    expect(canOpenGovernance(undefined)).toBe(false);
  });
});

describe("the choices, as the server has them", () => {
  test("in the order the screens list them", () => {
    expect(DLP_DETECTOR_IDS).toEqual(["cpf", "cnpj", "creditCard", "email", "phoneBr", "pixKey"]);
    expect(DLP_MODES).toEqual(["off", "audit", "approve", "block", "redact"]);
    expect(DLP_SCOPES).toEqual(["outbound", "all_tools"]);
    expect(DOMAIN_POLICY_MODES).toEqual(["off", "denylist", "allowlist"]);
    expect(MANDATORY_APPROVAL_CATEGORIES).toEqual([
      "external_send",
      "delete",
      "deploy",
      "code_exec",
      "browser_act",
      "financial",
    ]);
  });

  test("every detector the config has is listed", () => {
    expect([...DLP_DETECTOR_IDS].sort() as string[]).toEqual(Object.keys(off().dlp.detectors).sort());
  });
});

describe("a pasted list", () => {
  test("one entry per line or comma, trimmed, each once", () => {
    expect(parseListLines(" acme.com, example.org\n\n  ACME.com \nfoo.dev,,")).toEqual([
      "acme.com",
      "example.org",
      "foo.dev",
    ]);
  });

  test("nothing in it is no entry", () => {
    expect(parseListLines("")).toEqual([]);
    expect(parseListLines(" \n , \n")).toEqual([]);
  });

  test("shown one per line, and read back the same", () => {
    const list = ["acme.com", "*.example.org", "5511"];
    expect(formatListLines(list)).toBe("acme.com\n*.example.org\n5511");
    expect(parseListLines(formatListLines(list))).toEqual(list);
    expect(formatListLines([])).toBe("");
  });
});

describe("the posture", () => {
  test("paused by autonomy, every agent or chosen agents", () => {
    expect(isWorkspacePaused(off())).toBe(false);
    expect(isWorkspacePaused(null)).toBe(false);
    for (const pause of [{ autonomy: true }, { allAgents: true }, { agentIds: ["a1"] }]) {
      const c = off();
      c.pause = { ...c.pause, ...pause };
      expect({ pause, paused: isWorkspacePaused(c) }).toEqual({ pause, paused: true });
    }
  });

  test("each policy on counts once; the pause and the detectors alone don't", () => {
    expect(activeGuardrailPoliciesCount(off())).toBe(0);
    expect(activeGuardrailPoliciesCount(undefined)).toBe(0);
    const c = off();
    c.pause.allAgents = true;
    expect(activeGuardrailPoliciesCount(c)).toBe(0);
    c.domains.mode = "allowlist";
    c.outbound.emailDomainsMode = "denylist";
    c.outbound.whatsappMode = "allowlist";
    c.requireApproval.tools = ["github_merge"];
    c.requireApproval.categories = ["deploy", "delete"];
    c.dlp.mode = "redact";
    expect(activeGuardrailPoliciesCount(c)).toBe(5);
  });

  const level = (over: Partial<GovernanceAgentLevel>): GovernanceAgentLevel => ({
    id: "a",
    name: "A",
    handle: "a",
    approvalsLevel: "risky",
    approvalsLevelOwn: false,
    effectiveLevel: "risky",
    paused: false,
    ownerUserId: null,
    ...over,
  });

  test("agents that never ask, by the level that applies, and those with a level of their own", () => {
    const agentLevels = [
      level({ id: "1", effectiveLevel: "never", approvalsLevel: "never", approvalsLevelOwn: true }),
      level({ id: "2", effectiveLevel: "never" }),
      level({ id: "3", approvalsLevel: "always", effectiveLevel: "always", approvalsLevelOwn: true }),
      level({ id: "4" }),
    ];
    expect(neverAskAgentsCount({ agentLevels })).toBe(2);
    expect(overrideAgentsCount({ agentLevels })).toBe(2);
    expect(neverAskAgentsCount(null)).toBe(0);
    expect(overrideAgentsCount(undefined)).toBe(0);
  });

  test("operational incident statuses map to open, resolved or muted matching Data Foundation", () => {
    expect(operationalStatusGroup("reported")).toBe("open");
    expect(operationalStatusGroup("retried")).toBe("open");
    expect(operationalStatusGroup("escalated")).toBe("open");
    expect(operationalStatusGroup("resolved")).toBe("resolved");
    expect(operationalStatusGroup("muted")).toBe("muted");
  });
});

describe("access review scope presentation and inputFromAccess", () => {
  test("maps built-in, tool, and connector scopes to friendly keys and levels", () => {
    expect(describeReviewScope("vault:read")).toEqual({ scopeKey: "vault_read", toolName: null, level: "read" });
    expect(describeReviewScope("vault:write")).toEqual({ scopeKey: "vault_write", toolName: null, level: "write" });
    expect(describeReviewScope("setup:write")).toEqual({ scopeKey: "setup_write", toolName: null, level: "admin" });
    expect(describeReviewScope("sandbox:run")).toEqual({ scopeKey: "sandbox_run", toolName: null, level: "admin" });
    expect(describeReviewScope("browser:use")).toEqual({ scopeKey: "browser_use", toolName: null, level: "tool" });
    expect(describeReviewScope("desktop:use")).toEqual({ scopeKey: "desktop_use", toolName: null, level: "admin" });
    expect(describeReviewScope("tasks:read")).toEqual({ scopeKey: "issues_read", toolName: null, level: "read" });
    expect(describeReviewScope("connector:*")).toEqual({ scopeKey: "connector_all", toolName: null, level: "write" });
    expect(describeReviewScope("tool:run_code")).toEqual({ scopeKey: null, toolName: "run_code", level: "tool" });
    expect(describeReviewScope("github:repo.read")).toEqual({ scopeKey: null, toolName: null, level: "read" });
    expect(describeReviewScope("stripe:charges.write")).toEqual({ scopeKey: null, toolName: null, level: "write" });
    expect(describeReviewScope("custom:1:admin")).toEqual({ scopeKey: null, toolName: null, level: "admin" });
  });

  test("inputFromAccess omits built-in scopes whose tools are all denied (preventing phantom vault rows)", () => {
    const tool = (name: string, scope: string, state: "granted" | "denied" | "inherited") => ({
      name,
      label: name,
      description: "",
      connectionId: null,
      scope,
      sensitive: false,
      readOnly: scope.endsWith(":read"),
      state,
    });
    const access: AgentAccess = {
      all: false,
      builtins: [
        {
          scope: "vault:read",
          label: "See the Vault",
          state: "granted",
          tools: [tool("vault_list", "vault:read", "denied")],
        },
        {
          scope: "vault:write",
          label: "Edit Vault",
          state: "granted",
          tools: [tool("vault_save", "vault:write", "denied"), tool("vault_delete", "vault:write", "denied")],
        },
        {
          scope: "drive:read",
          label: "Drive",
          state: "granted",
          tools: [tool("read_artifact", "drive:read", "granted")],
        },
      ],
      connectors: [],
    };
    const body = inputFromAccess(access);
    expect(body.scopes).toEqual([{ connectionId: null, scope: "drive:read" }]);
    expect(body.tools.deny.map((t) => t.name).sort()).toEqual(["vault_delete", "vault_list", "vault_save"]);
  });
});
