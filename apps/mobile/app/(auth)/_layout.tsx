import { Stack } from "expo-router";
import { useFormSheetOptions } from "@/ui/navigation";
import { useTheme } from "@/ui/theme";

/** The fade between two screens on the stage: shorter than the logo's move, so the move is what's seen. */
const STAGE_FADE_MS = 220;

/**
 * Sign in and sign up (forgot password in place), your server and the QR scanner. They share the Doug's stage
 * (`AuthScaffold`): a short fade between them, so the Doug's logo stays put and only moves to its new place, never
 * slides sideways with the screen (docs/adr/doug-0060-animations.md, addendum 2026-11-28). "Onde fica o seu workspace?" is a
 * sheet over the sign-in.
 */
export default function AuthLayout() {
  const { colors } = useTheme();
  const sheet = useFormSheetOptions("fitToContents");
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        animation: "fade",
        animationDuration: STAGE_FADE_MS,
        contentStyle: { backgroundColor: colors.bg },
      }}
    >
      <Stack.Screen name="where" options={sheet} />
    </Stack>
  );
}
