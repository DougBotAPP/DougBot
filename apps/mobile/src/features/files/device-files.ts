import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

/**
 * The app's own file module (apps/mobile/modules/device-files): a file saved on the phone, and a PDF's pages on
 * Android. Absent in a build made before it: saving goes through the share sheet, a PDF through its card.
 */
interface DeviceFilesNative {
  /** Android: false before Android 10, where Downloads needs a permission the app doesn't ask. */
  canSave?(): boolean;
  save(uri: string, name: string, mime: string): Promise<boolean>;
  pdfPages?(uri: string): Promise<number[]>;
  pdfPage?(uri: string, index: number, width: number): Promise<string>;
}

const native = Platform.OS === "web" ? null : requireOptionalNativeModule<DeviceFilesNative>("DeviceFiles");

/** Whether Baixar saves by itself here (else the share sheet does it). */
export const canSaveToDevice = (): boolean => native !== null && (native.canSave?.() ?? true);

/** iOS: "Salvar em Arquivos", false when closed. Android: straight to Downloads. */
export const saveToDevice = async (uri: string, name: string, mime: string): Promise<boolean> => {
  if (!native) throw new Error("device files unavailable");
  return native.save(uri, name, mime);
};

/** Android only: the app draws a PDF's pages itself (iOS's web view draws them). */
export const drawsPdfPages = native?.pdfPages !== undefined && native.pdfPage !== undefined;

/** Each page's height over its width. */
export const pdfPages = (uri: string): Promise<number[]> =>
  native?.pdfPages?.(uri) ?? Promise.reject(new Error("pdf pages unavailable"));

/** A page as a picture `width` pixels wide. */
export const pdfPage = (uri: string, index: number, width: number): Promise<string> =>
  native?.pdfPage?.(uri, index, width) ?? Promise.reject(new Error("pdf pages unavailable"));
