import { and, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";

const { issues, artifacts } = schema;

/**
 * "Ask Ada to implement" works in the task's own conversation (ADR 0145). Work asked before that lives in the
 * requester's DM with the agent, as a thread whose root is a compact card (`meta.issueWork`). The agent's
 * instructions never show in the chat: they are built from the issue at run time (`issueWorkBrief`). Where the
 * issue came from a channel message, that conversation gets one discreet line (`meta.issueTaken`).
 */
export interface IssueWorkMeta {
  issueId: string;
  number: number;
  title: string;
  agentId: string;
}

/** `meta.issueWork` (the root card of an issue's work thread) or `meta.issueTaken` (the line where it came from). */
export function issueWorkOf(
  meta: Record<string, unknown> | null | undefined,
  key: "issueWork" | "issueTaken" = "issueWork",
) {
  const v = meta?.[key] as Partial<IssueWorkMeta> | undefined;
  if (!v || typeof v !== "object") return null;
  if (typeof v.issueId !== "string" || typeof v.number !== "number" || typeof v.title !== "string") return null;
  return {
    issueId: v.issueId,
    number: v.number,
    title: v.title,
    agentId: typeof v.agentId === "string" ? v.agentId : "",
  };
}

/**
 * The task block of a run in a task's conversation (ADR 0145), or in an older work thread of a DM, read from the
 * issue now (description, criteria and their state, PRs, files), so each turn sees what the team changed since
 * the last one. The conversation itself is the thread the run reads. `asked`: the agent was asked to implement it
 * (an assignee working on it); else it was called into the task's conversation.
 */
/**
 * A task that stands for a post of the approval portal's board (ADR 9001 §11): where the post is and which tools
 * move it. The client's own words are never here: the card's tool brings them as outside text.
 */
function portalPost(source: unknown) {
  const s = source as {
    type?: string;
    client?: string;
    cardId?: string;
    synced?: { card?: { stage?: string; item?: string } };
  };
  if (s?.type !== "portal" || !s.client || !s.cardId) return "";
  const stage = s.synced?.card?.stage;
  const post = s.synced?.card?.item;
  return [
    "## The post this task is",
    `This task is a post for the client "${s.client}" on the approval portal's board (card ${s.cardId}${stage ? `, stage: ${stage}` : ""}).`,
    "- Read the card first with `portal_board` for that client: its type, caption, files, production and post dates, and what the client last asked.",
    "- Write what you make on the card with `portal_card` (caption, files, description).",
    stage === "adjusting"
      ? `- The client asked for a change on this post${post ? ` (item ${post} at the portal)` : ""}. Read everything they asked with \`portal_board\` (each point they marked: a slide and a spot, or a second of the video; a voice note's words; the prints and links they attached, each one a Drive file you can open), make every change, and put the new version up yourself with \`send_new_version\`: every file of the post again, in order, and a one-line \`note\` of what changed. It goes straight to the client. Nobody of the team approves it first: don't ask and don't wait for an OK. You always deliver a new version: with the file you made it from, change that; with none, change the post's own picture or video (edit it, or make it again with the tools you have, keeping what the client didn't ask to change). Ask a person only for what no tool can give you (a photo only the client has). Once it is up, your person is told in private by the portal itself: say here, in one line, that it is up, with the link the tool answered.`
      : "- When the post is ready, send it for the team's review (`send_for_review`) and say so here. Nothing goes to the client before the team approves it in Review; once approved, Review sends it to the portal by itself (or `send_for_approval` naming this card, with the approved files, when a person of the team tells you to).",
    "- The stage and the task's status follow the portal on their own: never set them yourself.",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function issueWorkBrief(
  db: Executor,
  orgId: string,
  issueId: string,
  /** `personal`: a personal workspace's words (ADR 0159). */
  options: { asked?: boolean; inConversation?: boolean; personal?: boolean } = {},
): Promise<string | null> {
  const asked = options.asked ?? true;
  const [issue] = await db
    .select()
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.orgId, orgId)));
  if (!issue) return null;
  // Files attached when it was created, on comments or linked later: the agent opens them with `read_artifact`.
  const files = issue.artifactIds.length
    ? await db
        .select({ id: artifacts.id, title: artifacts.title })
        .from(artifacts)
        .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, issue.artifactIds), isNull(artifacts.deletedAt)))
    : [];
  const criteria = issue.criteria.map((c, i) => `${i + 1}. [${c.done ? "x" : " "}] ${c.text}`).join("\n");
  const prs = issue.pullRequests.map((p) => `- #${p.number} ${p.url}`).join("\n");
  const here = options.inConversation ?? true;
  return [
    asked ? `# Your task: issue #${issue.number}` : `# This conversation: task #${issue.number}`,
    asked
      ? `You were asked to implement issue #${issue.number} "${issue.title}" (status: ${issue.status}).`
      : `This is the conversation of task #${issue.number} "${issue.title}" (status: ${issue.status}). Someone called you into it: answer what they ask about the task.`,
    issue.description.trim() ? `## Description\n${issue.description.trim()}` : "",
    criteria ? `## Acceptance criteria\n${criteria}` : "",
    prs ? `## Pull requests linked\n${prs}` : "",
    portalPost(issue.source),
    files.length
      ? `## Files attached to the issue\n${files.map((f) => `- ${f.title} (artifact ${f.id})`).join("\n")}\nOpen each with \`read_artifact\` before you work on it: pictures and PDFs are shown to you, documents, sheets and audio come as text.`
      : "",
    [
      "## How to work on it",
      here
        ? "- This is the task's own conversation: everyone who sees the task reads it and writes here, and your replies land here. Say when you start, at each real step and when you finish, in your replies."
        : `- This conversation is private between you and the person who asked. ${options.personal ? "Everyone else who sees the task follows" : "The rest of the team follows"} the task's own conversation: post progress there with \`comment_issue\` when you start, at each real step and when you finish.`,
      asked
        ? `- Refer to the issue as #${issue.number} in your tools. Check each criterion you meet with \`update_issue\` (\`done_criteria\`), and link the pull request with \`update_issue\`. The issue's status follows your work on its own: don't set it yourself.`
        : `- Refer to the task as #${issue.number} in your tools. Change it only when someone asks you to.`,
      "- Merge, deploy and rollback follow your approvals here as anywhere else.",
    ].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}
