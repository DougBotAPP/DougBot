import { useLocalSearchParams } from "expo-router";
import { ApprovalDetailsScreen } from "@/features/approvals/RequestScreens";

/** A request's exact values, origin and deadline (`approval/<id>` pushes it, ADR 0273). */
export default function ApprovalDetailsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ApprovalDetailsScreen id={id} />;
}
