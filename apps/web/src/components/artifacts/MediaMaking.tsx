import { GEN_EXPECTED_MS } from "@dougbot/ui/gen-reveal";
import { useState } from "react";
import { GenCard } from "./GenCard";

/** The live run holds the place of the image or video until its reply takes over. */
export function MediaMaking({ kind }: { kind: "image" | "video" }) {
  const [since] = useState(() => Date.now());
  return (
    <div className="artifact-cards">
      <GenCard slides={[{ key: "making", kind, state: "waiting", since, expectedMs: GEN_EXPECTED_MS[kind] }]} />
    </div>
  );
}
