import type { Query } from "@tanstack/react-query";

// Under a number's "chats" prefix, a filter object selects a list, a string selects a conversation.
export const chatList = ({ queryKey: key }: Pick<Query, "queryKey">) =>
  key.length === 5 || (key.length === 6 && typeof key[5] === "object" && key[5] !== null);

export const overview = ({ queryKey }: Query) => queryKey.length === 4;
