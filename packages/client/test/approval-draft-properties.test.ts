import { afterEach, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { ApprovalDraft, ApprovalEmail } from "../src/api/types";
import { approvalDrafts, draftBatch, draftBlocked, pendingDraftEdits } from "../src/lib/approval-draft";
import { draftRecipients, editedWords } from "../src/lib/approval-words";

const draft: ApprovalDraft = {
  from: null,
  subject: null,
  bcc: { value: [], max: 2 },
  body: { value: "one\r\ntwo", maxLength: 15, required: true },
};

afterEach(() => approvalDrafts.clear());

// 9e0c3ce6d4, 433c7bcf21. The card submits the saved text once, including edits made before leaving a step.
test("every subset of edited messages is captured in card order, independently of later edits", () => {
  const names = ["a", "__proto__", "constructor", "b"];
  for (const ids of [names, [...names].reverse()]) {
    for (let mask = 0; mask < 16; mask++) {
      const changed = ids.filter((_, i) => mask & (1 << i));
      for (const id of ids) {
        approvalDrafts.open(id, draft);
        approvalDrafts.set(id, { body: changed.includes(id) ? id : "one\ntwo" });
        approvalDrafts.save(id);
        expect(approvalDrafts.get(id)?.saved).toBe(changed.includes(id) ? true : undefined);
      }
      const { edited, rest } = draftBatch([...ids, ...ids]);
      for (const id of ids) {
        approvalDrafts.open(id, draft);
        approvalDrafts.set(id, { body: "later" });
      }
      approvalDrafts.clear();
      expect([...edited]).toEqual(changed.map((id) => [id, { body: id }]));
      expect(rest).toEqual(ids.filter((id) => !changed.includes(id)));
    }
  }
});

test("changes, cancellation, reopening and clearing invalidate each button without sharing edits", () => {
  for (const body of ["", " ", "one\ntwo", "a".repeat(15), "a".repeat(16)]) {
    for (const bcc of ["", "wrong", " A@example.com;a@example.com", "a@b.co,b@b.co,c@b.co"]) {
      approvalDrafts.open("one", draft);
      approvalDrafts.open("two", draft);
      expect(draftBlocked("one")).toBe(false);
      approvalDrafts.set("one", { body, bcc });
      const blocked = !body.trim() || body.length > 15 || bcc === "wrong" || bcc.includes("c@b.co");
      expect(draftBlocked("one")).toBe(blocked);
      const edits = pendingDraftEdits("one");
      if (edits?.bcc) edits.bcc.length = 0;
      expect(draftBlocked("one")).toBe(blocked);
      expect(draftBlocked("two")).toBe(false);
      approvalDrafts.set("one", { body: "OK", bcc: "" });
      expect(draftBlocked("one")).toBe(false);
      expect(pendingDraftEdits("one")).toEqual({ body: "OK" });
      approvalDrafts.discard("one");
      expect(pendingDraftEdits("one")).toBeUndefined();
      approvalDrafts.clear();
      expect(approvalDrafts.get("two")).toBeUndefined();
    }
  }
});

// f231b3c8c8, a51dd1f9cf, 12ed40e430. Destinations stay on the card, and the gesture names the action.
test("edited cards keep hidden copies out of the recipient line and distinguish sending from publishing", () => {
  const t = ((key: string, o?: { to?: string }) => o?.to ?? key) as unknown as TFunction;
  for (const verb of ["draft", "send", "reply", "forward"] as const) {
    const email: ApprovalEmail = {
      verb,
      mailbox: "App",
      provider: null,
      from: "me@example.com",
      to: ["a@example.com"],
      cc: ["b@example.com"],
      bcc: ["hidden@example.com"],
      subject: "",
      body: "",
      original: null,
    };
    const tool = `mail_${verb}`;
    expect(draftRecipients(t, { tool, email, connector: "mail", params: { phone: "ignored" } })).toBe(
      "a@example.com, b@example.com",
    );
    expect(editedWords(t, { tool, email }).label).toBe(
      verb === "draft" ? "approval.draft.save" : "approval.draft.send",
    );
  }
  for (const prefix of ["", "mcp__", "app_"])
    for (const name of ["post", "tweet", "publish", "post_message", "send", "reply"]) {
      const action = ["post", "tweet", "publish"].includes(name) ? "Publish" : "Send";
      const words = editedWords(t, { tool: prefix + name });
      expect(words.hold).toBe(`approval.draft.hold${action}`);
      expect(words.slide).toBe(`approval.draft.slide${action}`);
    }
});
