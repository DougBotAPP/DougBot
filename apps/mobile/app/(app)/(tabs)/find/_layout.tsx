import { Stack } from "expo-router";

/** Buscar's tab: one screen, whose own options set the system's search bar (`SearchTab`). */
export default function FindStack() {
  return <Stack screenOptions={{ contentStyle: { backgroundColor: "transparent" } }} />;
}
