import { expect, test } from "bun:test";
import type { ApiClient } from "../src/api/client";
import type { Credential } from "../src/api/types";
import { settleSavedKey } from "../src/lib/right-hand";

test("an endpoint whose tests all failed moves no agent and becomes no default by itself", async () => {
  // Any call to the server would be a change: this client has none to make.
  const api = {} as ApiClient;
  const key = {
    id: "k",
    provider: "custom",
    label: "GW",
    endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "qa", check: "failed" }] },
  } as unknown as Credential;
  const agent = { id: "a", name: "Iara", model: "auto", brain: "model" };
  expect(await settleSavedKey(api, "org", key, agent, [])).toEqual({ kind: "other", other: "" });
  expect(await settleSavedKey(api, "org", key, undefined, [])).toEqual({ kind: "other", other: "" });
});
