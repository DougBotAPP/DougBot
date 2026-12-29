import type { Message } from "@dougbot/client";
import { houseAwayReplyLine } from "@dougbot/client/lib/house-texts";
import { useTranslation } from "react-i18next";
import { ReplyNoteLine } from "./ReplyNoteLine";

/** A reply the server marked as made without the house's material (doug-0136), on the phone. The web's `HouseAwayLine`. */
export function HouseAwayLine({ message }: { message: Message }) {
  if (message.author.type !== "agent" || message.meta?.houseAway !== true) return null;
  return <HouseAwayLineBody message={message} />;
}

function HouseAwayLineBody({ message }: { message: Message }) {
  const { t } = useTranslation();
  const line = houseAwayReplyLine(t, message.meta);
  return line ? <ReplyNoteLine icon="info" line={line} /> : null;
}
