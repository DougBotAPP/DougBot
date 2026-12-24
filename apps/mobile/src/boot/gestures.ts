import { TurboModuleRegistry } from "react-native";

// The gesture library gives its views the number of its native module (`_RNGH_MODULE_ID`), and that number exists only
// once JavaScript has asked for the module. Modules run on first use here (`inlineRequires`, metro.config.js), and the
// library's own files ask for it later than the app's first view: without this line Android closes the app as it opens
// ("Tried to access a non-existent registry").
TurboModuleRegistry.get("RNGestureHandlerModule");
