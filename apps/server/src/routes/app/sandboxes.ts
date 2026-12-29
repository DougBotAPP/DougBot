import {
  getAgentBrowser,
  getAgentComputer,
  getSandboxSettings,
  MAX_BROWSER_DOMAINS,
  requirePermission,
  SANDBOX_LIMITS,
  setAgentBrowserDomains,
  updateSandboxSettings,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { ComputerTarget } from "../machines";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Agent computer"];
const Computer = z
  .object({
    target: ComputerTarget.openapi({
      description:
        "Which computer the agent uses (ADR 0025): a connected computer, or none. Set with `PUT …/computer/target`.",
    }),
  })
  .openapi("AgentComputer");
const Settings = z
  .object({
    enabled: scalar.boolean,
    execTimeoutSeconds: scalar.number,
    maxTimeoutSeconds: scalar.number,
    requireApproval: scalar.boolean,
  })
  .openapi("SandboxSettings");
const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
const AgentBrowser = z
  .object({
    allowedDomains: z
      .array(scalar.text)
      .nullable()
      .openapi({ description: "Sites the browser may open (`*.example.com` covers the domain too); null = any." }),
    available: described.boolean("Its computer serves the browser now (it may still be offline)."),
    reason: z
      .enum(["no_machine", "machine_removed", "outdated", "switched_off", "not_installed", "not_reported"])
      .nullable()
      .openapi({
        description:
          "Why not: no connected computer, removed, runner too old, turned off on the computer, not ready there, or not reported yet.",
      }),
    detail: described.nullableText("The computer's own words when it isn't ready."),
    machine: z.object({ id: scalar.uuid, name: scalar.text }).nullable(),
    profileId: described.nullableUuid(
      "Its default browser: a shared browser profile it may use (ADR 0110); null = its own.",
    ),
  })
  .openapi("AgentBrowser");

/**
 * Which computer each agent uses (ADR 0025), the organization's Run code settings (on or off, a command's
 * default timeout, approval before running code) and each agent's browser (ADR 0040).
 */
export function sandboxRoutes(deps: AppDeps) {
  const { db } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const settingsView = async (orgId: string) => {
    const s = await getSandboxSettings(db, orgId);
    return {
      enabled: s.enabled,
      execTimeoutSeconds: s.execTimeoutSeconds,
      maxTimeoutSeconds: SANDBOX_LIMITS.maxTimeoutSeconds,
      requireApproval: s.requireApproval,
    };
  };
  workspace.get(
    "/agents/{agentId}/computer",
    {
      summary: "Which computer the agent uses (owner or admins)",
      params: AgentParams,
      responses: returns.ok(Computer),
    },
    async (c, { orgId, agentId }, userId) => c.json(await getAgentComputer(db, userId, orgId, agentId), 200),
  );

  workspace.get(
    "/sandbox-settings",
    {
      summary: "Settings of the agents' computers in the organization",
      responses: returns.ok(Settings),
    },
    async (c, { orgId }, userId) => {
      await requirePermission(db, userId, orgId, "read");
      return c.json(await settingsView(orgId), 200);
    },
  );

  workspace.put(
    "/sandbox-settings",
    {
      summary: "Change the computers' settings (admins): on/off, a command's default timeout, approval",
      body: objectBody({
        enabled: scalar.optionalBoolean,
        execTimeoutSeconds: z.number().int().min(5).max(SANDBOX_LIMITS.maxTimeoutSeconds).optional(),
        requireApproval: scalar.optionalBoolean,
      }),
      responses: returns.ok(Settings),
    },
    async (c, { orgId }, userId) => {
      await updateSandboxSettings(db, userId, orgId, c.req.valid("json"));
      return c.json(await settingsView(orgId), 200);
    },
  );

  const machinesHub = () => deps.extras?.sandbox?.machines?.hub;
  workspace.get(
    "/agents/{agentId}/browser",
    {
      summary: "The agent's browser: whether its computer can serve it, and the sites it may open (ADR 0040)",
      params: AgentParams,
      responses: returns.ok(AgentBrowser),
    },
    async (c, { orgId, agentId }, userId) =>
      c.json(await getAgentBrowser(db, machinesHub(), userId, orgId, agentId), 200),
  );

  workspace.put(
    "/agents/{agentId}/browser",
    {
      summary: "Set the sites the agent's browser may open (owner or admins); null or empty = any site",
      params: AgentParams,
      body: objectBody({
        allowedDomains: z.array(z.string().max(253)).max(MAX_BROWSER_DOMAINS).nullable(),
      }),
      responses: returns.ok(AgentBrowser),
    },
    async (c, { orgId, agentId }, userId) => {
      const { allowedDomains } = c.req.valid("json");
      return c.json(await setAgentBrowserDomains(db, machinesHub(), userId, orgId, agentId, allowedDomains), 200);
    },
  );

  return app;
}
