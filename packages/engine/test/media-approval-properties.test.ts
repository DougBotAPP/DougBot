import { expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { approvalView } from "../src/approvals";
import { setup } from "./fixtures";

test("5395864f0f only a built-in media approval hides a conversion adjacent to credits, never the brief or stored call", async () => {
  const f = await setup();
  try {
    const [row] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        toolUseId: crypto.randomUUID(),
        threadRootId: crypto.randomUUID(),
        tool: "generate_video",
        scope: "",
        actionHash: "media",
        title: "Video",
        params: {},
        why: "Video",
        expiresAt: new Date(Date.now() + 60000),
      })
      .returning();
    if (!row) throw Error("missing approval");
    const prompt = "Show 12 credits (USD 0.01) on a US$ 29 price tag.";
    for (const tool of ["generate_video", "generate_image", "purchase_check"]) {
      for (const connectionId of [null, crypto.randomUUID()]) {
        for (const credits of ["1 credit", "1.020 créditos", "1,020 credits", "3 creditos"]) {
          for (const conversion of [" (≈ US$ 1,02)", ", about $1.02", " = 1.02 USD", " – cerca de USD 1,02"]) {
            const why = `Cost ${credits}${conversion}. Keep $49 on the sign.`;
            const params = Object.freeze({ prompt, why });
            const view = approvalView({ ...row, tool, connectionId, params, why });
            const expected = connectionId || tool === "purchase_check" ? why : `Cost ${credits}. Keep $49 on the sign.`;
            expect(view).toMatchObject({
              why: expected,
              params: { why: expected, prompt },
              titleParams: { why: expected },
            });
            expect(params).toEqual({ prompt, why });
          }
        }
      }
    }
  } finally {
    await f.close();
  }
});
