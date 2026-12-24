export { imageSize } from "@dougbot/tokens/images";

/** A picture's size for a file's card in a message (`ArtifactLink`): only when both are known. */
export const pictureSize = (v: { width?: number | null; height?: number | null }) =>
  v.width && v.height ? { width: v.width, height: v.height } : {};
