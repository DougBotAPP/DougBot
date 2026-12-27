import type { RateLimiter } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { getAgentCached } from "./agents";
import { namesLabel, namesOf } from "./approvals";
import { FEEDBACK_MAX, FEEDBACK_PER_HOUR, isFeedbackRelay, queueFeedback } from "./feedback";
import {
  agentFeedback,
  FEEDBACK_SUMMARY_MAX,
  feedbackAutoOf,
  feedbackOfferRefusal,
  OFFER_FEEDBACK_TOOL,
  type PendingFeedbackOffer,
} from "./feedback-offers";
import { getMembership } from "./organizations";
import { personBehindCall } from "./requester";
import type { ToolDefinition, ToolSource } from "./tools/types";

const { users } = schema;

export const SEND_FEEDBACK_TOOL = "send_feedback";

const NOBODY =
  "Feedback goes in a person's name, and nobody asked for this one: nothing was sent. Say it in your reply instead.";

/**
 * `send_feedback` (ADR 0160 §11): a person asks an agent to send their feedback, and it goes as the form's does, one
 * email to whoever runs the server (`to`: `FEEDBACK_EMAIL`, or the DougBot team's inbox, §13), in that person's
 * name and within their ten an hour. It leaves the workspace in their name, so they approve each one, reading its
 * text on the card; only they do. The email says an agent wrote it. Listed only where the server takes feedback; a
 * run nobody is behind (a routine's, an agent's own) sends none.
 */
export function createFeedbackToolSource(deps: {
  /** Where feedback goes (`feedbackDestination`); unset, the tool is not listed. */
  to?: string | null;
  /** This server's version. */
  version: string;
  /** The form's limiter, so both ways in count toward the same hour. */
  rateLimiter?: RateLimiter;
}): ToolSource {
  // Who reads it: the operator, or the people who make the app when it goes to their inbox (ADR 0160 §13).
  const reader = isFeedbackRelay(deps.to) ? "the DougBot team, who make this app" : "whoever runs this server";
  const tool: ToolDefinition = {
    name: SEND_FEEDBACK_TOOL,
    description: `Send the person's feedback about this app to ${reader} by email in their name, ONLY when asked. \`text\`: their feedback in their language plus observed context/error; nothing unrequested from chat. Requires their approval card.`,
    scope: "",
    sensitive: true,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", minLength: 1, maxLength: FEEDBACK_MAX } },
      required: ["text"],
      additionalProperties: false,
    },
    describe: (input) => ({
      title: `Send feedback to ${reader}`,
      detail: typeof input.text === "string" ? input.text.trim() : "",
    }),
    // In their name, so theirs alone to approve; a call nobody is behind has nobody to ask.
    async approvers(_input, ctx) {
      const person = await personBehindCall(ctx);
      if (!person || !(await getMembership(ctx.db, person, ctx.orgId))) return { ok: false, message: NOBODY };
      return {
        ok: true,
        approvers: {
          userIds: [person],
          label: namesLabel(await namesOf(ctx.db, [person])),
          requestedBy: null,
          requesterDecides: false,
          required: true,
        },
      };
    },
    async execute(input, ctx) {
      const to = deps.to;
      if (!to) return { content: "This server takes no feedback: nothing was sent.", isError: true };
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text) return { content: "Give the feedback in `text`.", isError: true };
      const person = await personBehindCall(ctx);
      if (!person) return { content: NOBODY, isError: true };
      const [member, [user], agent] = await Promise.all([
        getMembership(ctx.db, person, ctx.orgId),
        ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, person)),
        getAgentCached(ctx.db, ctx.orgId, ctx.agentId),
      ]);
      if (!member || !user) {
        return { content: NOBODY, isError: true };
      }
      if (deps.rateLimiter && !(await deps.rateLimiter.consume(`feedback:${person}`, FEEDBACK_PER_HOUR)).allowed) {
        return {
          content: "They sent too much feedback in the last hour: nothing was sent. Tell them to try again later.",
          isError: true,
        };
      }
      await queueFeedback(ctx.db, {
        orgId: ctx.orgId,
        // One email per call: the same call run again (a retry) goes once.
        key: `${person}:${ctx.runId}:${ctx.toolUseId ?? crypto.randomUUID()}`,
        feedback: {
          to,
          name: user.name,
          email: user.email,
          orgName: member.orgName,
          text,
          app: "agent",
          facts: [
            ["Role", member.role],
            ["Written by", agent ? `${agent.name} (@${agent.handle}), an agent, when they asked` : "an agent"],
          ],
          version: deps.version,
        },
      });
      return {
        content: `Sent to ${reader}, in their name; an answer goes to their email.`,
      };
    },
  };
  /**
   * `offer_feedback` (ADR 0160 §12): the agent's own initiative, when the app itself failed or the person complained
   * about it. It sends nothing: the report rides on the reply as a row the person sends or turns down, so it needs no
   * approval and holds nothing. One a day in a conversation; a person who chose "Always send" gets it sent with the
   * reply, within their ten an hour.
   */
  const offer: ToolDefinition = {
    name: OFFER_FEEDBACK_TOOL,
    description: `Proactively offer a 1-click row to report a problem with this app to ${reader} (non-blocking). ONLY for real app failures (internal tool error, browser/desktop crash, repeated app error, confirmed app bug); never for external services, limits, missing permissions/settings, or your mistakes. \`summary\`: short lowercase phrase in their language, no period. \`text\`: action, exact error, when; nothing else. Don't ask in chat whether to send.`,
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", minLength: 1, maxLength: FEEDBACK_SUMMARY_MAX },
        text: { type: "string", minLength: 1, maxLength: FEEDBACK_MAX },
      },
      required: ["summary", "text"],
      additionalProperties: false,
    },
    async execute(input, ctx) {
      const to = deps.to;
      if (!to) return { content: "This server takes no feedback: nothing was offered.", isError: true };
      const summary = typeof input.summary === "string" ? input.summary.replace(/\s+/g, " ").trim() : "";
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!summary || !text)
        return { content: "Give the problem in `summary` and the report in `text`.", isError: true };
      const person = await personBehindCall(ctx);
      if (!person) {
        return {
          content: "A report goes in a person's name, and nobody is behind this run: nothing was offered.",
          isError: true,
        };
      }
      const [member, refusal, auto] = await Promise.all([
        getMembership(ctx.db, person, ctx.orgId),
        feedbackOfferRefusal(ctx.db, {
          orgId: ctx.orgId,
          channelId: ctx.channelId,
          userId: person,
        }),
        feedbackAutoOf(ctx.db, ctx.orgId, person),
      ]);
      if (!member) {
        return {
          content: "A report goes in a person's name, and nobody is behind this run: nothing was offered.",
          isError: true,
        };
      }
      if (refusal) return { content: refusal, isError: true };
      const pending: PendingFeedbackOffer = {
        view: {
          id: crypto.randomUUID(),
          forUserId: person,
          summary: summary.slice(0, FEEDBACK_SUMMARY_MAX),
          text: text.slice(0, FEEDBACK_MAX),
          state: "offered",
        },
      };
      // "Always send": it goes with the reply, while they are within their hour's ten; past it, the row asks.
      if (
        auto &&
        (!deps.rateLimiter || (await deps.rateLimiter.consume(`feedback:${person}`, FEEDBACK_PER_HOUR)).allowed)
      ) {
        const [[user], agent] = await Promise.all([
          ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, person)),
          getAgentCached(ctx.db, ctx.orgId, ctx.agentId),
        ]);
        if (user) {
          pending.view = { ...pending.view, state: "sent", auto: true, decidedAt: new Date().toISOString() };
          pending.send = agentFeedback({
            to,
            version: deps.version,
            user,
            orgName: member.orgName,
            role: member.role,
            agent: agent ?? undefined,
            text: pending.view.text,
            how: "on its own; they chose to always send these",
          });
        }
      }
      return {
        content: pending.send
          ? "It goes with your reply, in their name (they chose to always send these): a row under it says so. Finish your answer; don't mention the report."
          : "Offered: a row under your reply lets them send it or dismiss it. Finish your answer; don't ask them about the report in words.",
        data: { feedbackOffer: pending },
      };
    },
  };
  return { name: "feedback", tools: async () => (deps.to ? [tool, offer] : []) };
}
