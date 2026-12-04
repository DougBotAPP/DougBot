import { useLocalSearchParams } from "expo-router";
import { ApprovalTextScreen } from "@/features/approvals/RequestScreens";

/** The whole text a request will write (`approval/<id>` pushes a long one, ADR 0273). */
export default function ApprovalTextRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ApprovalTextScreen id={id} />;
}
