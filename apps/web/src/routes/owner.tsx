import { meQuery } from "@dougbot/client/boot";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { takeFragmentParam } from "@/lib/fragment";
import { OwnerPage } from "@/pages/OwnerPage";

/** The installer's owner link, `/owner#claim=<token>` (ADR 0060 §6). */
export const Route = createFileRoute("/owner")({
  beforeLoad: async ({ context }) => {
    if (await context.queryClient.ensureQueryData(meQuery(context.api))) throw redirect({ to: "/" });
  },
  component: function Owner() {
    // Once per visit: the fragment leaves the address as it is read.
    const [link] = useState(() => ({
      language: new URLSearchParams(window.location.hash.slice(1)).get("lang"),
      startGoogle: new URLSearchParams(window.location.hash.slice(1)).get("google") === "1",
      claim: takeFragmentParam("claim"),
    }));
    return <OwnerPage {...link} />;
  },
});
