# doug-0255. Behavioral checks for CLI tools and context budgets

Accepted 2026-12-29. Extends ADRs 0068 and 0098.

A model that sees only a list of tool names in a prompt has a different decision to make from a model with a shell, a browser and a searchable catalog. Asking for a structured answer also changes how it ends its turn. A shorter tool description can save context while making the model choose a slower or less safe route.

The harness eval builds a fresh Acme workspace in memory. It imports the engine's policy sections, lean prompt builder, tool sources, catalog, MCP listing and discovery functions. A fixed sample of native CLI input contracts competes with the listed tools. The model receives ordinary tool definitions and returns native tool calls. The Model Gateway handles optional live requests. Discovery runs locally and all other actions receive authored results. No command, handoff, upload or deployment takes place.

Each case records an observed failure, a behavior to protect or a control for ordinary work. The grader checks observable calls, their order, limits and the assistant's words. CI validates fixtures, runs scripted model exchanges and enforces byte ceilings without provider access. The context report measures the serialized system and tool definitions separately from the deferred catalog. A fixed tokenizer makes changes comparable across providers.

For a prompt or tool change, add a case that fails before the edit and passes after it. Compare repeated samples on the same model, keep the controls passing and stay within the context ceilings. A drop in any case's pass rate fails the comparison. A gain elsewhere cannot offset it. Inspect the traces and repeat noisy comparisons before changing a rule or raising a ceiling.

These checks measure model choices within one turn. Tool authorization, actual delivery and background wake-ups still need their own integration tests. Only fictional scenarios and results belong in the repository.
