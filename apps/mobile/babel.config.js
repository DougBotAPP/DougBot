/**
 * babel-preset-expo runs React Compiler 1.0 (when `experiments.reactCompiler` is enabled in
 * app.config.ts) before adding the Reanimated 4 worklets plugin (`react-native-worklets/plugin`),
 * and resolves `@/*` paths from tsconfig.json.
 *
 * Explicit `"react-compiler"` options pin the React 19 runtime (`react/compiler-runtime`), keep
 * bailouts non-fatal in both dev and production builds (`panicThreshold: "none"`), and ensure
 * `"worklet"` directives are always opted out alongside Expo's defaults (`widget`, `use no memo`,
 * `use no forget`).
 */
module.exports = (api) => {
  api.cache(true);
  return {
    presets: [
      [
        "babel-preset-expo",
        {
          "react-compiler": {
            target: "19",
            panicThreshold: "none",
            customOptOutDirectives: ["worklet"],
          },
        },
      ],
    ],
  };
};
