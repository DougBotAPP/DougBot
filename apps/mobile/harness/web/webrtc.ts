/**
 * react-native-webrtc for the screen harness (harness/README.md): the browser's own WebRTC, which the call code reads
 * the same way. Never in a build (metro.config.js `HARNESS_WEB`).
 */
const g = globalThis as unknown as Record<string, unknown>;
export const RTCPeerConnection = g.RTCPeerConnection;
export const RTCIceCandidate = g.RTCIceCandidate;
export const RTCSessionDescription = g.RTCSessionDescription;
export const MediaStream = g.MediaStream;
export const MediaStreamTrack = g.MediaStreamTrack;
export const mediaDevices = (typeof navigator !== "undefined" ? navigator.mediaDevices : undefined) ?? {
  getUserMedia: () => Promise.reject(new Error("no media on the harness")),
};
export const RTCView = () => null;
export const RTCPIPView = () => null;
export const ScreenCapturePickerView = () => null;
export const RTCAudioSession = { audioSessionDidActivate: () => {}, audioSessionDidDeactivate: () => {} };
export const permissions = { query: async () => "denied", request: async () => false };
export const registerGlobals = () => {};
export const startIOSPIP = () => {};
export const stopIOSPIP = () => {};
