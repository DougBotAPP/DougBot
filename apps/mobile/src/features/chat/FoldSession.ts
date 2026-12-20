import { createContext } from "react";
import type { LayoutChoice } from "./fold-layout";

export const FoldSession = createContext<{ choice: LayoutChoice; choose: (choice: LayoutChoice) => void }>({
  choice: "auto",
  choose: () => {},
});
