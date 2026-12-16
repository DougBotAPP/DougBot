import { useLocalSearchParams } from "expo-router";
import { RoutineAlertSheet } from "@/features/activity/RoutineAlertSheet";
import { goBack } from "@/features/shared/parts";

/** A routine's alert with no message to open, whole, over whatever is on screen (presentation set in `_layout`). */
export default function AlertRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <RoutineAlertSheet id={id} onClose={goBack} />;
}
