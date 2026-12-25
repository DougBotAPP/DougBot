import { Dimensions, Platform } from "react-native";
import { duoOf } from "./pane-layout";

/** An iPad, as the system says it: its big screen is a desk, an iPhone Duo's open one a book (`pane-layout.ts`). */
export const PAD = Platform.OS === "ios" && Platform.isPad;

const screen = Dimensions.get("screen");
/** An iPhone Duo, open or closed: the same device all along, whichever screen is lit. */
export const DUO = duoOf(Platform.OS, PAD, screen.width, screen.height);
