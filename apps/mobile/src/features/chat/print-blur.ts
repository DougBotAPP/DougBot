import { type Area, pixels } from "@dougbot/client/lib/print-privacy";

interface BlurCrop {
  clip: { left: number; top: number; wide: number; tall: number };
  src: { left: number; top: number; wide: number; tall: number };
  dst: { left: number; top: number; wide: number; tall: number };
  sigma: number;
}

/**
 * Computes the padded sub-rect needed to blur a redaction area without convolving the entire full-resolution image.
 * Pads by `3 * sigma` (the Gaussian support radius) clamped to surface bounds so edges blur cleanly without dark halos.
 */
export function blurCropRect(
  area: Area,
  surfaceWidth: number,
  surfaceHeight: number,
  imageWidth: number,
  imageHeight: number,
): BlurCrop {
  const { left, top, wide, tall, sigma } = pixels(area, surfaceWidth, surfaceHeight);
  const pad = Math.ceil(sigma * 3);
  const dstLeft = Math.max(0, left - pad);
  const dstTop = Math.max(0, top - pad);
  const dstRight = Math.min(surfaceWidth, left + wide + pad);
  const dstBottom = Math.min(surfaceHeight, top + tall + pad);
  const dstWide = Math.max(1, dstRight - dstLeft);
  const dstTall = Math.max(1, dstBottom - dstTop);

  const scaleX = imageWidth / surfaceWidth;
  const scaleY = imageHeight / surfaceHeight;
  const srcLeft = Math.max(0, dstLeft * scaleX);
  const srcTop = Math.max(0, dstTop * scaleY);
  const srcRight = Math.min(imageWidth, dstRight * scaleX);
  const srcBottom = Math.min(imageHeight, dstBottom * scaleY);

  return {
    clip: { left, top, wide, tall },
    src: { left: srcLeft, top: srcTop, wide: Math.max(1, srcRight - srcLeft), tall: Math.max(1, srcBottom - srcTop) },
    dst: { left: dstLeft, top: dstTop, wide: dstWide, tall: dstTall },
    sigma,
  };
}
