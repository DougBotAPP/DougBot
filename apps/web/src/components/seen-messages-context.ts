import { createContext } from "react";

/** Loaded message IDs in the open conversation, so anchor cards never duplicate approvals already in the chat. */
export const SeenMessagesContext = createContext<Pick<ReadonlySet<string>, "has"> | undefined>(undefined);
