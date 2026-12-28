import { Stack } from "expo-router";
import { useMemo } from "react";
import { coverBarOptions, usePushedOptions } from "@/ui";
import { clearLayout } from "@/ui/navigation";

/** Configurações: Você at the tab's root, its clear bar over the sky (as when it was pushed). */
export default function YouStack() {
  const pushed = usePushedOptions();
  const indexOptions = useMemo(() => ({ ...pushed, ...coverBarOptions }), [pushed]);
  return (
    <Stack screenLayout={clearLayout}>
      <Stack.Screen name="index" options={indexOptions} />
    </Stack>
  );
}
