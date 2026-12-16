import type { ReactNode } from "react";

const ICONS: Record<string, ReactNode> = {
  widgets: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="2" />
    </>
  ),
  home: <path d="M4 10.6 12 4l8 6.6V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z" />,
  shield: (
    <>
      <path d="M12 3.6 18.5 6v5.4c0 3.8-2.6 6.6-6.5 8-3.9-1.4-6.5-4.2-6.5-8V6z" />
      <path d="m9 12 2.2 2.2L15.2 10" />
    </>
  ),
  alert: (
    <>
      <path d="M12 4.4 21 19.6H3z" />
      <path d="M12 9.6v4.4M12 16.8v.01" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M5.5 5.5l1.6 1.6M16.9 16.9l1.6 1.6M18.5 5.5l-1.6 1.6M7.1 16.9l-1.6 1.6" />
    </>
  ),
  moon: <path d="M19.4 14.6A7.8 7.8 0 0 1 9.4 4.6a7.8 7.8 0 1 0 10 10z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  calendar: (
    <>
      <rect x="3.6" y="5.2" width="16.8" height="15" rx="3" />
      <path d="M3.6 9.8h16.8M8 3.4v3.6M16 3.4v3.6" />
    </>
  ),
  trophy: (
    <>
      <path d="M8 4.4h8v4.8a4 4 0 0 1-8 0z" />
      <path d="M8 6H5.4a2 2 0 0 0 2.4 3.4M16 6h2.6a2 2 0 0 1-2.4 3.4M12 13.4v3.4M8.6 19.6h6.8M10 16.8h4" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.4" />
      <path d="M12 7.4V12l3.2 1.9" />
    </>
  ),
  table: (
    <>
      <rect x="3.6" y="4.6" width="16.8" height="14.8" rx="2.6" />
      <path d="M3.6 9.6h16.8M3.6 14.6h16.8M9.4 4.6v14.8" />
    </>
  ),
  check: <path d="m5 12.6 4.4 4.4L19 7" />,
  checkbox: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="4.4" />
      <path d="m8.2 12.2 2.7 2.7 4.9-5.8" />
    </>
  ),
  list: (
    <>
      <path d="M8.4 6.4h11M8.4 12h11M8.4 17.6h11" />
      <circle cx="4.4" cy="6.4" r="1" fill="currentColor" stroke="none" />
      <circle cx="4.4" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4.4" cy="17.6" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  type: <path d="M5 6.4V5h14v1.4M12 5v14M9 19h6" />,
  hash: <path d="M9.4 4 7.4 20M16.6 4l-2 16M4.4 9.4h16M3.6 14.6h16" />,
  button: (
    <>
      <rect x="3.4" y="6.4" width="17.2" height="11.2" rx="4" />
      <path d="M10.2 9.6v4.8l4-2.4z" />
    </>
  ),
  counter: (
    <>
      <rect x="3" y="6.4" width="7.6" height="11.2" rx="2.4" />
      <rect x="13.4" y="6.4" width="7.6" height="11.2" rx="2.4" />
      <path d="M6.8 9.8v4.4M4.6 12h4.4M15.4 12h3.6" />
    </>
  ),
  progress: (
    <>
      <path d="M4 9.4h16M4 14.6h16" opacity=".4" />
      <path d="M4 9.4h9.6M4 14.6h5.4" strokeWidth="2.6" />
    </>
  ),
  drag: (
    <>
      <circle cx="9" cy="6.6" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="15" cy="6.6" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="9" cy="12" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="15" cy="12" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="9" cy="17.4" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="15" cy="17.4" r="1.35" fill="currentColor" stroke="none" />
    </>
  ),
  right: <path d="m9.4 5.6 6.4 6.4-6.4 6.4" />,
  back: <path d="M14.6 5.6 8.2 12l6.4 6.4" />,
  up: <path d="m6.4 14.4 5.6-5.6 5.6 5.6" />,
  down: <path d="m6.4 9.6 5.6 5.6 5.6-5.6" />,
  trash: (
    <path d="M4.4 6.8h15.2M9.4 6.8V4.6h5.2v2.2M6.4 6.8l.9 12.4a1.6 1.6 0 0 0 1.6 1.4h6.2a1.6 1.6 0 0 0 1.6-1.4l.9-12.4M10 10.6v6M14 10.6v6" />
  ),
  eye: (
    <>
      <path d="M2.8 12S6.3 6.8 12 6.8 21.2 12 21.2 12 17.7 17.2 12 17.2 2.8 12 2.8 12Z" />
      <circle cx="12" cy="12" r="2.6" />
    </>
  ),
  wifi: (
    <>
      <path d="M3.4 9.4a12.6 12.6 0 0 1 17.2 0M6.4 12.6a8.2 8.2 0 0 1 11.2 0M9.4 15.8a4 4 0 0 1 5.2 0" />
      <circle cx="12" cy="19" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  wifioff: (
    <>
      <path d="M3.4 9.4a12.6 12.6 0 0 1 4-2.4M10.2 6.7a12.6 12.6 0 0 1 10.4 2.7M6.4 12.6a8.2 8.2 0 0 1 4.2-2M13.6 11a8.2 8.2 0 0 1 3 1.6M9.4 15.8a4 4 0 0 1 5.2 0M4 4l16 16" />
      <circle cx="12" cy="19" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.4" />
      <path d="M3.6 12h16.8M12 3.6c2.4 2.3 3.6 5.1 3.6 8.4s-1.2 6.1-3.6 8.4c-2.4-2.3-3.6-5.1-3.6-8.4s1.2-6.1 3.6-8.4z" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.4" width="14" height="9.6" rx="2.6" />
      <path d="M8.2 10.4V7.8a3.8 3.8 0 0 1 7.6 0v2.6" />
    </>
  ),
  unlink: (
    <path d="M9.6 14.4a4 4 0 0 1 0-5.6l2.4-2.4a4 4 0 0 1 5.6 5.6l-1.4 1.4M14.4 9.6a4 4 0 0 1 0 5.6l-2.4 2.4a4 4 0 0 1-5.6-5.6l1.4-1.4M4 4l16 16" />
  ),
  pause: (
    <>
      <rect x="6.4" y="4.6" width="3.8" height="14.8" rx="1.4" />
      <rect x="13.8" y="4.6" width="3.8" height="14.8" rx="1.4" />
    </>
  ),
  play: <path d="M8 5.4v13.2l10.4-6.6z" />,
  refresh: <path d="M19.4 12a7.4 7.4 0 1 1-2.2-5.2M19.4 4.6v4.2h-4.2" />,
  sparkle: (
    <>
      <path d="M12 3.6 13.8 9l5.4 1.8-5.4 1.8L12 18l-1.8-5.4L4.8 10.8 10.2 9z" />
      <path d="M18.4 15.6l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6 6 18" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.4" />
      <path d="M12 11v5.2M12 7.8v.01" />
    </>
  ),
  layers: (
    <>
      <path d="m12 3.8 8.4 4.4L12 12.6 3.6 8.2z" />
      <path d="m3.6 12.4 8.4 4.4 8.4-4.4M3.6 16.4 12 20.8l8.4-4.4" />
    </>
  ),
  phone: (
    <>
      <rect x="6.6" y="2.8" width="10.8" height="18.4" rx="2.8" />
      <path d="M10.4 18.4h3.2" />
    </>
  ),
  spin: <path d="M12 3.6a8.4 8.4 0 1 0 8.4 8.4" />,
  camera: (
    <>
      <path d="M4 8.4h3.2l1.4-2.2h6.8l1.4 2.2H20a1.6 1.6 0 0 1 1.6 1.6v8a1.6 1.6 0 0 1-1.6 1.6H4a1.6 1.6 0 0 1-1.6-1.6v-8A1.6 1.6 0 0 1 4 8.4z" />
      <circle cx="12" cy="13.8" r="3.4" />
    </>
  ),
  pencil: (
    <>
      <path d="M4.4 19.6l4.2-1 10.2-10.2a2.2 2.2 0 0 0-3.1-3.1L5.5 15.5z" />
      <path d="m14 6.8 3.2 3.2" />
    </>
  ),
  monitor: (
    <>
      <rect x="3" y="4.2" width="18" height="12.2" rx="2.4" />
      <path d="M8.4 20h7.2M12 16.4V20" />
    </>
  ),
  more: (
    <>
      <circle cx="5.2" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="18.8" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 3.4v2.2M12 18.4v2.2M3.4 12h2.2M18.4 12h2.2M6.2 6.2l1.6 1.6M16.2 16.2l1.6 1.6M17.8 6.2l-1.6 1.6M7.8 16.2l-1.6 1.6" />
    </>
  ),
  arrowup: <path d="M12 19V5M6 11l6-6 6 6" />,
  send: (
    <>
      <path d="M4.2 11.4 19.8 4.4l-4.4 15.2-3.8-5.2-7.4-3z" />
      <path d="m11.6 14.4 4.2-4.4" />
    </>
  ),
  resize: <path d="M19 13v6h-6M19 19l-6-6M13 5h6v6" />,
  pin: (
    <>
      <path d="M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.3V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.7a2 2 0 0 0-1.1-1.8l-1.8-.9A2 2 0 0 1 15 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </>
  ),
  pinOff: (
    <>
      <path d="M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.3V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.7a2 2 0 0 0-1.1-1.8l-1.8-.9A2 2 0 0 1 15 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
      <path d="M4 4l16 16" />
    </>
  ),
  package: (
    <>
      <path d="m12 3.6 8 4.4v8L12 20.4 4 16V8z" />
      <path d="m4 8 8 4.4L20 8M12 12.4v8M8 5.8l8 4.4" />
    </>
  ),
  wallet: (
    <>
      <rect x="3.4" y="6" width="17.2" height="13.4" rx="2.8" />
      <path d="M3.4 9.6h17.2M15.4 14h2.2" />
    </>
  ),
  truck: (
    <>
      <path d="M3.4 6.4h10.2v9.8H3.4zM13.6 10h3.6l3.4 3.6v2.6h-7z" />
      <circle cx="7.4" cy="17.6" r="1.8" />
      <circle cx="16.8" cy="17.6" r="1.8" />
    </>
  ),
  drop: <path d="M12 3.6c3.5 4.4 5.4 7.5 5.4 10.2a5.4 5.4 0 0 1-10.8 0c0-2.7 1.9-5.8 5.4-10.2z" />,
  cart: (
    <>
      <path d="M3.4 4.8h2.4l2.1 10.4h9.6l1.9-7.2H7.2" />
      <circle cx="9.4" cy="19" r="1.3" />
      <circle cx="17" cy="19" r="1.3" />
    </>
  ),
  chevronDown: <path d="m6.4 9.6 5.6 5.6 5.6-5.6" />,
};

export function Icon({ name, className, size = 20 }: { name: string; className?: string; size?: number }) {
  const content = ICONS[name] ?? ICONS.widgets;
  return (
    <svg
      className={`ic${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {content}
    </svg>
  );
}
