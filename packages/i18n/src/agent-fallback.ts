/**
 * Per-agent multi-LLM priority & fallback strings (`docs/adr/doug-0171-agent-fallback-chain.md`).
 * Typed via `LooseWords` on `en` / `pt-BR` to keep TS key-union instantiation well below TS2589.
 */

export { agentFallbackEn } from "./agent-fallback.en";
export { agentFallbackPtBR } from "./agent-fallback.pt-BR";
