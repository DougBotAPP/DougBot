import { bootExtraIcons } from "../icons/boot-icons";
import { sourceIcons } from "../icons/source";
import type { IconShape } from "../icons/types";
import { widgetExtraIcons } from "../icons/widget-icons";

const kit = { ...sourceIcons, ...bootExtraIcons, ...widgetExtraIcons };
/** Widget specs have stable names. Resolve them to the same glyph on both surfaces. */
export const widgetIcons: Record<string, IconShape[]> = {
  widgets: kit.grid,
  monitor: kit.computer,
  play: kit.play,
  home: kit.home,
  shield: kit.shield,
  alert: kit.alert,
  sun: [
    ["circle", { cx: "12", cy: "12", r: "4", transform: "scale(.833333)" }],
    [
      "path",
      {
        d: "M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M5.5 5.5l1.6 1.6M16.9 16.9l1.6 1.6M18.5 5.5l-1.6 1.6M7.1 16.9l-1.6 1.6",
        transform: "scale(.833333)",
      },
    ],
  ],
  moon: [["path", { d: "M19.4 14.6A7.8 7.8 0 0 1 9.4 4.6a7.8 7.8 0 1 0 10 10z", transform: "scale(.833333)" }]],
  plus: kit.plus,
  minus: [["path", { d: "M5 12h14", transform: "scale(.833333)" }]],
  calendar: kit.calendar,
  trophy: [
    ["path", { d: "M8 4.4h8v4.8a4 4 0 0 1-8 0z", transform: "scale(.833333)" }],
    [
      "path",
      {
        d: "M8 6H5.4a2 2 0 0 0 2.4 3.4M16 6h2.6a2 2 0 0 1-2.4 3.4M12 13.4v3.4M8.6 19.6h6.8M10 16.8h4",
        transform: "scale(.833333)",
      },
    ],
  ],
  clock: kit.clock,
  table: kit.table,
  check: kit.check,
  checkbox: kit.approve,
  list: kit.list,
  type: kit.textTool,
  hash: kit.channel,
  button: kit.play,
  counter: [
    ["rect", { x: "3", y: "6.4", width: "7.6", height: "11.2", rx: "2.4", transform: "scale(.833333)" }],
    ["rect", { x: "13.4", y: "6.4", width: "7.6", height: "11.2", rx: "2.4", transform: "scale(.833333)" }],
    ["path", { d: "M6.8 9.8v4.4M4.6 12h4.4M15.4 12h3.6", transform: "scale(.833333)" }],
  ],
  progress: kit.chart,
  drag: kit.grip,
  up: kit.chevronUp,
  down: kit.chevronDown,
  back: kit.chevronLeft,
  right: kit.chevronRight,
  trash: kit.trash,
  eye: kit.eye,
  wifi: [
    [
      "path",
      {
        d: "M3.4 9.4a12.6 12.6 0 0 1 17.2 0M6.4 12.6a8.2 8.2 0 0 1 11.2 0M9.4 15.8a4 4 0 0 1 5.2 0",
        transform: "scale(.833333)",
      },
    ],
    ["circle", { cx: "12", cy: "19", r: "1", fill: "currentColor", stroke: "none", transform: "scale(.833333)" }],
  ],
  wifioff: [
    [
      "path",
      {
        d: "M3.4 9.4a12.6 12.6 0 0 1 4-2.4M10.2 6.7a12.6 12.6 0 0 1 10.4 2.7M6.4 12.6a8.2 8.2 0 0 1 4.2-2M13.6 11a8.2 8.2 0 0 1 3 1.6M9.4 15.8a4 4 0 0 1 5.2 0M4 4l16 16",
        transform: "scale(.833333)",
      },
    ],
    ["circle", { cx: "12", cy: "19", r: "1", fill: "currentColor", stroke: "none", transform: "scale(.833333)" }],
  ],
  globe: kit.globe,
  lock: kit.lock,
  unlink: [
    [
      "path",
      {
        d: "M9.6 14.4a4 4 0 0 1 0-5.6l2.4-2.4a4 4 0 0 1 5.6 5.6l-1.4 1.4M14.4 9.6a4 4 0 0 1 0 5.6l-2.4 2.4a4 4 0 0 1-5.6-5.6l1.4-1.4M4 4l16 16",
        transform: "scale(.833333)",
      },
    ],
  ],
  pause: kit.pause,
  refresh: kit.refresh,
  sparkle: kit.sparkle,
  save: [
    [
      "path",
      { d: "M5 4.6h10.4L19.4 8.6V19a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1V5.6a1 1 0 0 1 1-1z", transform: "scale(.833333)" },
    ],
    ["path", { d: "M7.6 4.6v4.8h7.2V4.6M7.6 20v-6h8.8v6", transform: "scale(.833333)" }],
  ],
  x: kit.close,
  info: kit.info,
  layers: kit.layers,
  phone: kit.phone,
  signal: [
    ["path", { d: "M4 18v-3M9.2 18v-6M14.4 18V8.6M19.6 18V4.6", "stroke-width": "2.2", transform: "scale(.833333)" }],
  ],
  battery: [
    ["rect", { x: "2.8", y: "8", width: "16", height: "8", rx: "2.2", transform: "scale(.833333)" }],
    ["path", { d: "M21 10.8v2.4", "stroke-width": "2.4", transform: "scale(.833333)" }],
    [
      "rect",
      {
        x: "5",
        y: "10.2",
        width: "9",
        height: "3.6",
        rx: "1",
        fill: "currentColor",
        stroke: "none",
        transform: "scale(.833333)",
      },
    ],
  ],
  chat: kit.message,
  grid: kit.grid,
  spin: [["path", { d: "M12 3.6a8.4 8.4 0 1 0 8.4 8.4", transform: "scale(.833333)" }]],
  link: kit.link,
  inbox: kit.archiveBox,
  camera: [
    [
      "path",
      {
        d: "M4 8.4h3.2l1.4-2.2h6.8l1.4 2.2H20a1.6 1.6 0 0 1 1.6 1.6v8a1.6 1.6 0 0 1-1.6 1.6H4a1.6 1.6 0 0 1-1.6-1.6v-8A1.6 1.6 0 0 1 4 8.4z",
        transform: "scale(.833333)",
      },
    ],
    ["circle", { cx: "12", cy: "13.8", r: "3.4", transform: "scale(.833333)" }],
  ],
  mic: kit.mic,
  send: kit.send,
  bolt: kit.bolt,
  settings: kit.settings,
  image: kit.image,
  more: kit.more,
  menu: kit.menu,
  arrowup: kit.arrowUp,
  pencil: kit.edit,
  wave: kit.waveform,
  hand: kit.hand,
  resize: [["path", { d: "M6 20 20 6M13 20l7-7M19 20l1-1", transform: "scale(.833333)" }]],
};
