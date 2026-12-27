import modelUrl from "@tesseract.js-data/por/4.0.0_best_int/por.traineddata.gz?url";
import coreUrl from "print-ocr-core/tesseract-core.wasm?url";
import { createOCREngine, type OCREngine } from "tesseract-wasm";

let enginePromise: Promise<OCREngine> | null = null;

function getEngine(): Promise<OCREngine> {
  if (!enginePromise) {
    enginePromise = (async () => {
      const [binary, trained] = await Promise.all([fetch(coreUrl), fetch(modelUrl)]);
      if (!binary.ok || !trained.ok || !trained.body) throw new Error();
      const model = await new Response(trained.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
      const engine = await createOCREngine({ wasmBinary: await binary.arrayBuffer() });
      engine.loadModel(model);
      engine.setVariable("tessedit_pageseg_mode", "11");
      return engine;
    })().catch((error) => {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

self.onmessage = async ({ data }: MessageEvent<ImageData>) => {
  try {
    const engine = await getEngine();
    engine.loadImage(data);
    try {
      self.postMessage(
        engine.getTextBoxes("line").map(({ rect, text }) => ({
          text,
          left: rect.left / data.width,
          top: rect.top / data.height,
          right: rect.right / data.width,
          bottom: rect.bottom / data.height,
        })),
      );
    } finally {
      engine.clearImage();
    }
  } catch {
    self.postMessage(null);
  }
};
