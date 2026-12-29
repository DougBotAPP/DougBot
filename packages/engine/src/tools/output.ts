import type { ToolDefinition, ToolOutput } from "./types";

export const str = (v: unknown) => (typeof v === "string" ? v : "");

export const failed = (error: unknown): ToolOutput => ({
  content: `Failed: ${error instanceof Error ? error.message : String(error)}`,
  isError: true,
});

/** Opt-in for built-ins whose normal refusal is the error message. Connector errors and tools
 * with their own diagnostics keep their separate handling in the gateway or tool. */
export function withToolErrors(execute: ToolDefinition["execute"]): ToolDefinition["execute"] {
  return async (input, ctx) => {
    try {
      return await execute(input, ctx);
    } catch (error) {
      return failed(error);
    }
  };
}
