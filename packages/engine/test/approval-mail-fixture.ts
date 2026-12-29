import type { ToolSource } from "../src";

export function approvalMail(why: string) {
  const sent: string[] = [];
  const mail: ToolSource = {
    name: "mail",
    tools: async () => [
      {
        name: "reply_to_received_email",
        description: "Reply to a received email",
        scope: "",
        sensitive: true,
        inputSchema: {
          type: "object",
          properties: { email_id: { type: "string" }, subject: { type: "string" }, text: { type: "string" } },
        },
        execute: async (input) => {
          sent.push((input as { text: string }).text);
          return { content: "sent" };
        },
      },
    ],
  };

  const reply = (emailId: string, text: string) => ({
    name: "reply_to_received_email",
    input: { email_id: emailId, subject: "Re: Feedback", text, why },
  });

  return { sent, mail, reply };
}
