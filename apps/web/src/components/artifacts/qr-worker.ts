import jsQR from "jsqr";

interface QrWorkerRequest {
  id: number;
  data: ArrayBuffer;
  width: number;
  height: number;
}

const scope = self as unknown as {
  addEventListener: (type: "message", listener: (event: MessageEvent<QrWorkerRequest>) => void) => void;
  postMessage: (message: { id: number; result: string | null }) => void;
};

scope.addEventListener("message", (event) => {
  const { id, data, width, height } = event.data;
  try {
    const found = jsQR(new Uint8ClampedArray(data), width, height);
    scope.postMessage({ id, result: found?.data ?? null });
  } catch {
    scope.postMessage({ id, result: null });
  }
});
