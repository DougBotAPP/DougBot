import { usePanePart } from "@/ui/pane";

/** Whether what draws here stands in the column beside the page. */
export const useInColumn = () => usePanePart() === "column";
