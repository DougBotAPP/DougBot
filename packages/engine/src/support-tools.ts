import type { RateLimiter } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { getAgentCached } from "./agents";
import { namesLabel, namesOf } from "./approvals";
import { getMembership } from "./organizations";
import { personBehindCall } from "./requester";
import { queueSupportEmail, SUPPORT_MAX, SUPPORT_NOBODY, SUPPORT_PER_HOUR } from "./support";
import type { ToolDefinition, ToolOutput, ToolSource } from "./tools/types";

const { users } = schema;

export const CONTACT_SUPPORT_TOOL = "contact_support";

/**
 * `contact_support`: a person asks the agent for help with the installation itself (something stopped working, a
 * setting doesn't apply), and the agent sends a summary to whoever runs it, by email, in that person's name and with
 * their address on Reply-To. It leaves the workspace and reaches the people who deployed this installation, so the
 * person reads it on a card and approves it first; only they do, at every level of "Aprovações". Listed only where the
 * server has a support address (`SUPPORT_EMAIL`), and never for a run nobody is behind (a routine's, an agent's own).
 */
export function createSupportToolSource(deps: {
  /** Where a summary goes (`SUPPORT_EMAIL`); unset, the tool is not listed. */
  to?: string | null;
  /** This installation's client code (`DOUG_CLIENT_CODE`), when it has one. */
  clientCode?: string | null;
  /** This server's address, for the email's picture. */
  publicUrl: string;
  /** This server's version. */
  version: string;
  /** The hour's limit, shared with the feedback form's own (`SUPPORT_PER_HOUR`). */
  rateLimiter?: RateLimiter;
}): ToolSource {
  const tool: ToolDefinition = {
    name: CONTACT_SUPPORT_TOOL,
    description: `Send a summary of a problem with this installation itself (the app not working, a page that fails, an error someone hit) to whoever runs it, by email in the person's name, only when they ask you to ('chama o suporte', 'avisa quem cuida do sistema', 'abre um chamado'). \`text\`: the problem in that person's language and words: what was being done, what happened as it appeared, when, and what was already tried. Nothing from the conversation they didn't ask to send. They read it on a card and approve it before it goes.`,
    scope: "",
    sensitive: true,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", minLength: 1, maxLength: SUPPORT_MAX } },
      required: ["text"],
      additionalProperties: false,
    },
    describe: (input) => ({
      title: "Send to support",
      detail: typeof input.text === "string" ? input.text.trim() : "",
    }),
    // In their name, so theirs alone to approve; a call nobody is behind has nobody to ask.
    async approvers(_input, ctx) {
      const person = await personBehindCall(ctx);
      if (!person) return { ok: false, message: SUPPORT_NOBODY };
      const [member, names] = await Promise.all([getMembership(ctx.db, person, ctx.orgId), namesOf(ctx.db, [person])]);
      if (!member) return { ok: false, message: SUPPORT_NOBODY };
      return {
        ok: true,
        approvers: {
          userIds: [person],
          label: namesLabel(names),
          requestedBy: null,
          requesterDecides: false,
          required: true,
        },
      };
    },
    async execute(input, ctx): Promise<ToolOutput> {
      const to = deps.to;
      if (!to) return { content: "This installation takes no support requests: nothing was sent.", isError: true };
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text) return { content: "Give the problem in `text`.", isError: true };
      const person = await personBehindCall(ctx);
      if (!person) return { content: SUPPORT_NOBODY, isError: true };
      const [member, [user], agent] = await Promise.all([
        getMembership(ctx.db, person, ctx.orgId),
        ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, person)),
        getAgentCached(ctx.db, ctx.orgId, ctx.agentId),
      ]);
      if (!member || !user) return { content: SUPPORT_NOBODY, isError: true };
      if (deps.rateLimiter && !(await deps.rateLimiter.consume(`support:${person}`, SUPPORT_PER_HOUR)).allowed) {
        return {
          content: "They sent too many requests in the last hour: nothing was sent. Tell them to try again later.",
          isError: true,
        };
      }
      await queueSupportEmail(ctx.db, {
        orgId: ctx.orgId,
        // One email per call: the same call run again (a retry) goes once.
        key: `${person}:${ctx.runId}:${ctx.toolUseId ?? crypto.randomUUID()}`,
        to,
        publicUrl: deps.publicUrl,
        summary: {
          name: user.name,
          email: user.email,
          orgName: member.orgName,
          text,
          agent: agent ? { name: agent.name, handle: agent.handle } : null,
          clientCode: deps.clientCode ?? null,
          version: deps.version,
        },
      });
      return {
        content:
          "Sent to support, in their name; an answer goes to their email. Tell them it went and finish your reply.",
      };
    },
  };
  return { name: "support", tools: async () => (deps.to ? [tool] : []) };
}
