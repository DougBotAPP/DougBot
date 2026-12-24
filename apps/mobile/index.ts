// The gestures' native module before any view, then the car (nothing in a build without CarPlay), then the app.
import "./src/boot/gestures";
import "./src/features/carplay/boot";
import "expo-router/entry";
