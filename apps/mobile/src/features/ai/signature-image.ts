import { SIGNATURE_INK, signatureName, signatureSize, visibleSignature } from "@dougbot/client/lib/signature-pad";
import { AlphaType, ColorType, ImageFormat, matchFont, Skia } from "@shopify/react-native-skia";
import { launchImageLibraryAsync } from "expo-image-picker";
import { Platform } from "react-native";

export function suggestedSignature(name: string) {
  const text = signatureName(name);
  if (!text) return null;
  const font = matchFont({
    fontFamily: Platform.OS === "ios" ? "Snell Roundhand" : "cursive",
    fontStyle: "italic",
    fontSize: 96,
  });
  if (font.getGlyphIDs(text).includes(0)) return null;
  const bounds = font.measureText(text);
  const scale = Math.min(1, 1500 / Math.max(1, bounds.width));
  const surface = Skia.Surface.Make(Math.ceil(bounds.width * scale) + 64, Math.ceil(bounds.height * scale) + 48);
  if (!surface) return null;
  const paint = Skia.Paint();
  let snapshot: ReturnType<typeof surface.makeImageSnapshot> | null = null;
  try {
    paint.setColor(Skia.Color(SIGNATURE_INK));
    paint.setAntiAlias(true);
    const canvas = surface.getCanvas();
    canvas.translate(32, 24);
    canvas.scale(scale, scale);
    canvas.drawText(text, -bounds.x, -bounds.y, paint, font);
    surface.flush();
    snapshot = surface.makeImageSnapshot();
    return snapshot.encodeToBase64(ImageFormat.PNG, 100) || null;
  } finally {
    snapshot?.dispose();
    paint.dispose();
    surface.dispose();
  }
}

export async function pickSignature() {
  const result = await launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 });
  if (result.canceled) return null;
  const file = result.assets[0];
  if (!file || (file.fileSize ?? 0) > 10_000_000) throw new Error("Invalid signature file");
  signatureSize(file.width, file.height);
  const data = await Skia.Data.fromURI(file.uri);
  let image: ReturnType<typeof Skia.Image.MakeImageFromEncoded> = null;
  let surface: ReturnType<typeof Skia.Surface.Make> = null;
  let paint: ReturnType<typeof Skia.Paint> | null = null;
  let snapshot: ReturnType<NonNullable<ReturnType<typeof Skia.Surface.Make>>["makeImageSnapshot"]> | null = null;
  try {
    image = Skia.Image.MakeImageFromEncoded(data);
    if (!image) throw new Error("Invalid image");
    const { width, height } = signatureSize(image.width(), image.height());
    surface = Skia.Surface.Make(width, height);
    if (!surface) throw new Error("No surface");
    paint = Skia.Paint();
    surface
      .getCanvas()
      .drawImageRect(
        image,
        Skia.XYWHRect(0, 0, image.width(), image.height()),
        Skia.XYWHRect(0, 0, width, height),
        paint,
      );
    surface.flush();
    snapshot = surface.makeImageSnapshot();
    const pixels = snapshot.readPixels(0, 0, {
      width,
      height,
      colorType: ColorType.RGBA_8888,
      alphaType: AlphaType.Unpremul,
    });
    if (!(pixels instanceof Uint8Array) || !visibleSignature(pixels)) throw new Error("Blank signature");
    return snapshot.encodeToBase64(ImageFormat.PNG, 100);
  } finally {
    snapshot?.dispose();
    paint?.dispose();
    surface?.dispose();
    image?.dispose();
    data.dispose();
  }
}
