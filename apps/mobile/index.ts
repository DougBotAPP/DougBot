// The gestures' native module before any view, then the car (nothing in a build without CarPlay), then screen freeze, then the app.
import "./src/boot/gestures";
import "./src/features/carplay/boot";
import { enableFreeze } from "react-native-screens";

// Freeze blurred screens via react-freeze before Expo Router mounts any navigator so covered tabs and stacked routes
// skip React reconciliation and Fabric shadow-tree commits while invisible.
if (typeof enableFreeze === "function") enableFreeze(true);

import "expo-router/entry";
