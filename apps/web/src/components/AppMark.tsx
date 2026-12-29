import { appMark } from "@dougbot/client/lib/apps";
import { Icon, ProviderLogo } from "@dougbot/ui";

/** An app's face: its brand's mark from a verified address, the computer for a local program, or its initial. */
export function AppMark({
  app,
  size = "sm",
}: {
  app: { brand: string | null; displayKind: string; name: string };
  size?: "xs" | "sm" | "tile";
}) {
  const mark = appMark(app);
  if (mark.kind === "brand") return <ProviderLogo id={mark.id} size={size} />;
  return (
    <span className={`ac-brand ac-brand--${size} ac-brand--mono`} aria-hidden="true">
      {mark.kind === "computer" ? <Icon name="computer" /> : <span className="ac-brand__initial">{mark.letter}</span>}
    </span>
  );
}
