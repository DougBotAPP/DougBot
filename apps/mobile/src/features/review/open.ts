import { router } from "@/ui/navigation";

export const openReview = (id: string, changesVersion?: number) =>
  router.push(changesVersion === undefined ? `/review/${id}` : `/review/${id}?changes=${changesVersion}`);
