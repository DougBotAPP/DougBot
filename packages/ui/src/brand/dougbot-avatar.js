// Re-export the DougBot SVG drawer from its dedicated module so `faces-*.js` stays free of the 14.5 KB SVG drawer
// unless explicitly imported (product mark or app icon export).
export { createIconDrawer, default } from "./dougbot-svg-drawer.js";
