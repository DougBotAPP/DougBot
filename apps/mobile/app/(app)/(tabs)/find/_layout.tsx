import { Stack } from "expo-router";
import { clearLayout } from "@/ui/navigation";

/** Buscar's tab: one screen, whose own options set the system's search bar (`SearchTab`). */
export default function FindStack() {
  return <Stack screenLayout={clearLayout} screenOptions={{ contentStyle: { backgroundColor: "transparent" } }} />;
}
