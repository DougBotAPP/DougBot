/** react-native-incall-manager for the screen harness: nothing to route on the web (harness/README.md). */
const noop = () => {};
const InCallManager = new Proxy({} as Record<string, unknown>, { get: () => noop });
export default InCallManager;
