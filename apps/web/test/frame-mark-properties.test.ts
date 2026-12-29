import { expect, test } from "bun:test";
import { FrameMark, frameBoxOf, pointOnFrame } from "../src/components/video-review/FrameMark";

function player(width: number, height: number, videoWidth: number, videoHeight: number) {
  const box = { width, height, left: 21.5, top: -12 };
  const parentElement = { getBoundingClientRect: () => box };
  const frame = frameBoxOf({
    parentElement,
    videoWidth,
    videoHeight,
    getBoundingClientRect: () => ({
      width: Math.max(1, width - 16),
      height: Math.max(1, height - 12),
      left: box.left + 5,
      top: box.top + 9,
    }),
  } as HTMLVideoElement);
  return { frame, box, parentElement };
}

test("bf29fb061f pins and areas stay on the same part of a contained picture during a proportional resize", () => {
  for (const width of [280, 320, 375.5, 414, 768, 1440]) {
    const height = (width * 3) / 4;
    for (const ratio of [9 / 16, 1, 16 / 9, 21 / 9]) {
      const { frame, box, parentElement } = player(width, height, ratio * 1080, 1080);
      if (!frame) throw new Error("Missing frame");
      expect(frame.width / frame.height).toBeCloseTo(ratio, 10);
      expect(frame.left + frame.width / 2).toBeCloseTo(5 + (width - 16) / 2, 10);
      expect(frame.top + frame.height / 2).toBeCloseTo(9 + (height - 12) / 2, 10);
      for (const size of [0, 0.2, 1])
        for (const x of [size / 2, 0.5, 1 - size / 2])
          for (const y of [size / 2, 0.5, 1 - size / 2]) {
            const mark = FrameMark({ frame, spot: { x, y, areaWidth: size || null, areaHeight: size || null } });
            const style = mark?.props.style;
            const pixels = (value: string, span: number) => {
              expect(value).toEndWith("%");
              return (Number.parseFloat(value) * span) / 100;
            };
            const left = pixels(style.left, width),
              top = pixels(style.top, height);
            for (const scale of [0.5, 1, 1.75]) {
              expect((pixels(style.left, width * scale) / scale - frame.left) / frame.width).toBeCloseTo(x, 10);
              expect((pixels(style.top, height * scale) / scale - frame.top) / frame.height).toBeCloseTo(y, 10);
            }
            if (size) {
              expect(pixels(style.width, width) / frame.width).toBeCloseTo(size, 10);
              expect(pixels(style.height, height) / frame.height).toBeCloseTo(size, 10);
            }
            const event = { clientX: box.left + left, clientY: box.top + top, currentTarget: parentElement };
            const point = pointOnFrame(event as Parameters<typeof pointOnFrame>[0], frame, true);
            expect(point?.x).toBeCloseTo(x, 10);
            expect(point?.y).toBeCloseTo(y, 10);
          }
    }
  }
});

test("bf29fb061f a hidden player never emits a position with an empty denominator", () => {
  for (const width of [0, 360])
    for (const height of [0, 240]) {
      if (!width || !height) expect(player(width, height, 1920, 1080).frame).toBeNull();
    }
});
