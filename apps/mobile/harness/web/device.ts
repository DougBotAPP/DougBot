/**
 * The device the harness stands for (harness/README.md): an iPad when the window is big, an iPhone Duo with
 * `?device=duo`. Never in a build (metro.config.js `HARNESS_WEB`).
 */
export const PAD = typeof location === "undefined" || new URLSearchParams(location.search).get("device") !== "duo";
