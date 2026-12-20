import type { ApprovalPortal, ApprovalPortals } from "@dougbot/adapters";

/** One portal answering for whatever workspace is asked: the tests whose context has no database to say whose it is. */
export const everywhere = (portal: ApprovalPortal | null): ApprovalPortals => ({
  forOrg: async () => portal,
  embedded: async () => true,
  inUse: async () => [],
});
