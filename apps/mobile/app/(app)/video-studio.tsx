import { useApi } from "@dougbot/client";
import { Redirect, useLocalSearchParams } from "expo-router";
import { ReviewScreen } from "@/features/review/ReviewScreen";
import { StudioScreen } from "@/features/review/StudioScreen";
import { isSafeId } from "@/features/shared/logic";

export default function VideoStudioRoute() {
  const { page, production, review } = useLocalSearchParams<{ page?: string; production?: string; review?: string }>();
  const { studio } = useApi();
  if (review && isSafeId(review)) return <ReviewScreen key={review} id={review} studio />;
  if (!studio) return <Redirect href="/tools" />;
  return (
    <StudioScreen
      studio={studio}
      page={page ?? "home"}
      id={production && isSafeId(production) ? production : undefined}
    />
  );
}
