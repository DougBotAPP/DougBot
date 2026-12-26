/**
 * DougBot's three font families (IDENTIDADE.md §5) are bundled natively into iOS (`UIAppFonts` in `Info.plist`) and
 * Android (`assets/fonts/`) by the `expo-font` config plugin in `app.config.ts`. Both platforms resolve `DB_FONTES`
 * synchronously on Frame 0 (PostScript names on iOS, file stems on Android) without loading or duplicating the 1.81 MiB
 * of `.ttf` assets in the Metro JS bundle. Web uses `fonts.web.ts`.
 */
export function useAppFonts(): boolean {
  return true;
}
