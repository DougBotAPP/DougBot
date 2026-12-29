import { describe, expect, test } from "bun:test";
import { MODEL_CATALOG, PROVIDER_IDS } from "@dougbot/providers";
import { exhaust, product } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import {
  apiModelName,
  autoMakerOf,
  keyLine,
  keyLooksValid,
  keyName,
  keyStepHint,
  keyThinks,
  modelChoices,
  PROVIDERS,
  providerGuess,
  providerOf,
  providersForKey,
  shownKeys,
} from "../src/lib/providers";

const ids = (key: string) => providersForKey(key).map((p) => p.id);
const AQ = "AQ.Ab8RN6LxSampleOnlyKey_0123456789-abc";
const AIZA = "AIzaSyD-sample0only1key2for3tests4567";
// Joined at run time: the secret scan reads a literal OpenRouter key shape as a real key.
const OPENROUTER = ["sk", "or", "v1", "0123456789abcdef".repeat(4)].join("-");

describe("whose key is it", () => {
  test("the same providers as the server's catalog, the most used first: Claude, OpenAI, Gemini, OpenRouter", () => {
    // A workspace's own endpoint (`custom`) has a form of its own, never a key's; Inception is the server's navigator.
    const ids = PROVIDERS.map((p) => p.id);
    expect([...ids].sort()).toEqual(PROVIDER_IDS.filter((id) => id !== "custom" && id !== "inception").sort());
    expect(ids.slice(0, 4)).toEqual(["anthropic", "openai", "gemini", "openrouter"]);
  });

  test("a Gemini key, either kind AI Studio hands out, fits Gemini alone, whichever provider was chosen", () => {
    expect(ids(AQ)).toEqual(["gemini"]);
    expect(ids(AIZA)).toEqual(["gemini"]);
    expect(providerGuess(AQ, "anthropic")).toBe("gemini");
    expect(providerGuess(AIZA, "zai")).toBe("gemini");
    expect(keyLooksValid("gemini", ` ${AQ} `)).toBe(true);
    expect(keyLooksValid("gemini", "AQ.short")).toBe(false);
    expect(keyLooksValid("gemini", "sk-0123456789abcdef0123456789abcdef")).toBe(false);
  });

  test("other keys keep their providers: any sk- key could be several, Claude's and the plans' are their own", () => {
    expect(ids("sk-0123456789abcdef0123456789abcdef")).toEqual(["openai", "deepseek", "moonshot", "minimax"]);
    expect(ids("sk-ant-api03-abcdefghijklmnop")).toEqual(["anthropic"]);
    expect(ids("0123456789abcdef0123456789abcdef.AbCdEfGhIjKlMnOp")).toEqual(["zai", "minimax"]);
    // A MiniMax plan key (sk-cp-) never fits MiniMax.
    expect(ids("sk-cp-abcdefghijklmnopqrst")).toEqual(["openai"]);
  });

  test("an OpenRouter key fits OpenRouter alone, whichever provider was chosen", () => {
    expect(ids(OPENROUTER)).toEqual(["openrouter"]);
    expect(providerGuess(OPENROUTER, "openai")).toBe("openrouter");
    expect(keyLooksValid("openrouter", ` ${OPENROUTER} `)).toBe(true);
    expect(keyLooksValid("openrouter", "sk-or-v1-short")).toBe(false);
    expect(keyLooksValid("openrouter", "sk-0123456789abcdef0123456789abcdef")).toBe(false);
    expect(providerOf("openrouter")).toMatchObject({ label: "OpenRouter", site: "openrouter.ai/keys" });
  });

  test("the key panel's first step: where a plan's key goes, billing, who passes calls on; nothing for the others", () => {
    const hint = (id: string) => {
      const p = providerOf(id);
      return p && keyStepHint(p);
    };
    expect(hint("moonshot")).toBe("connectAi.key.notPlan");
    expect(hint("gemini")).toBe("connectAi.key.billing");
    expect(hint("anthropic")).toBeUndefined();
    expect(hint("openai")).toBeUndefined();
    // Both pass what is sent on to the model's maker or host.
    expect(hint("openrouter")).toBe("connectAi.key.privacy");
    expect(hint("commandcode")).toBe("connectAi.key.privacy");
  });
});

describe("Command Code", () => {
  // Joined at run time: a literal key shape reads as a real key to the secret scan.
  const key = (n: number) => ["user", "x".repeat(n)].join("_");
  test("0045ea7740: the Command Code suffix starts at 16 characters, including hyphens and underscores", () => {
    exhaust(product([0, 1, 14, 15, 16, 17, 31, 32, 64], ["x", "-", "_"]), ([length, char]) => {
      const value = key(length).replaceAll("x", char);
      expect(keyLooksValid("commandcode", value)).toBe(length >= 16);
      expect(ids(value).includes("commandcode")).toBe(length >= 16);
    });
  });

  test("04ea9dad2e: every Command Code choice follows server availability or a live workspace key", () => {
    const models = Object.entries(MODEL_CATALOG).map(([id, m]) => ({
      id,
      label: m.label,
      provider: m.provider,
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      ...(m.pick !== undefined ? { pick: m.pick } : {}),
    }));
    const expected = models.filter((m) => m.provider === "commandcode").map((m) => m.id);
    expect(expected).toHaveLength(26);
    exhaust(
      product([true, false], [true, false], [undefined, true, false], [true, false]),
      ([platform, hasKey, available, revoked]) => {
        const keys = [
          { id: "a", provider: "anthropic" },
          ...(hasKey ? [{ id: "c", provider: "commandcode", revokedAt: revoked ? "2026-01-01" : null }] : []),
        ];
        const choices =
          modelChoices(
            models.map((m) => ({ ...m, available })),
            keys,
            platform,
          ).find(([g]) => g === "commandcode")?.[1] ?? [];
        expect(choices.map((c) => c.model.id)).toEqual((available ?? (hasKey && !revoked)) ? expected : []);
        expect(choices.every((c) => c.available)).toBe(true);
      },
    );
  });
});

describe("Muse", () => {
  // Joined at run time: a literal key shape reads as a real key to the secret scan.
  const key = ["LLM", "1234567890123456", "x".repeat(24)].join("_");
  test("a key is LLM_, a number and its secret, and fits Muse alone whichever provider was chosen", () => {
    expect(providerOf("meta")).toMatchObject({ label: "Muse", site: "dev.meta.ai" });
    expect(keyLooksValid("meta", ` ${key} `)).toBe(true);
    expect(keyLooksValid("meta", "LLM_short")).toBe(false);
    expect(ids(key)).toEqual(["meta"]);
    expect(providerGuess(key, "zai")).toBe("meta");
  });
});

describe("OpenDesign", () => {
  // Joined at run time: a literal key shape reads as a real key to the secret scan.
  const key = ["od", "x".repeat(24)].join("_");
  test("it publishes no key format: any key without spaces goes, and no pasted key is guessed to be its", () => {
    expect(providerOf("opendesign")).toMatchObject({ label: "OpenDesign", site: "open-design.ai/cloud/dashboard" });
    expect(keyLooksValid("opendesign", ` ${key} `)).toBe(true);
    expect(keyLooksValid("opendesign", "has a space")).toBe(false);
    expect(keyLooksValid("opendesign", "short")).toBe(false);
    expect(ids(key)).not.toContain("opendesign");
    expect(ids(AQ)).toEqual(["gemini"]);
    const p = providerOf("opendesign");
    expect(p && keyStepHint(p)).toBe("connectAi.key.privacy");
  });

  test("its models show only to a workspace with its key, all 12 and choosable", () => {
    const models = Object.entries(MODEL_CATALOG).map(([id, m]) => ({
      id,
      label: m.label,
      provider: m.provider,
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      ...(m.pick !== undefined ? { pick: m.pick } : {}),
    }));
    const group = (credentials: { id: string; provider: string }[]) =>
      modelChoices(models, credentials, true).find(([g]) => g === "opendesign")?.[1];
    expect(group([])).toBeUndefined();
    const withKey = group([{ id: "k1", provider: "opendesign" }]);
    expect(withKey).toHaveLength(12);
    expect(withKey?.every((c) => c.available)).toBe(true);
  });
});

describe("a saved key's line", () => {
  const t = ((key: string, o?: Record<string, unknown>) => `${key} ${JSON.stringify(o)}`) as unknown as TFunction;
  test("a key named after its provider says only how it ends, any other name says the provider too", () => {
    expect(keyLine(t, { label: "Claude", provider: "anthropic", keyHint: "0000" })).toBe(
      'vault.item.endsIn {"hint":"0000"}',
    );
    expect(keyLine(t, { label: " claude ", provider: "anthropic", keyHint: "0000" })).toBe(
      'vault.item.endsIn {"hint":"0000"}',
    );
    expect(keyLine(t, { label: "Marketing", provider: "anthropic", keyHint: "0000" })).toBe(
      'newAgent.otherKeyDesc {"provider":"Claude","hint":"0000"}',
    );
  });

  test("an endpoint's key is named by its own name and its line says where it is, never the raw id custom", () => {
    const endpoint = { style: "openai" as const, baseURL: "https://api.example.com/v1", models: [{ id: "m1" }] };
    const cc = { label: "Gateway Sul", provider: "custom", keyHint: "x7Qp", endpoint };
    expect(keyName(cc)).toBe("Gateway Sul");
    expect(keyName({ label: "Marketing", provider: "anthropic" })).toBe("Claude");
    expect(keyLine(t, cc)).toBe('newAgent.otherKeyDesc {"provider":"api.example.com","hint":"x7Qp"}');
    // A local server with no key: only where it is, with its port.
    const local = { ...cc, keyHint: "", endpoint: { ...endpoint, baseURL: "http://127.0.0.1:11434/v1" } };
    expect(keyLine(t, local)).toBe("127.0.0.1:11434");
  });

  test("a key saved more than once: one row, its line counting every copy", () => {
    expect(keyLine(t, { label: "Claude", provider: "anthropic", keyHint: "0000", copies: 3 })).toBe(
      'vault.item.endsIn {"hint":"0000"} · settings.keyCopies {"count":4}',
    );
    const row = { revokedAt: null, id: "a", copies: 1 };
    const keys = [row, { revokedAt: null, id: "b", copyOf: "a" }, { revokedAt: "2026-11-01", id: "c" }];
    expect(shownKeys(keys)).toEqual([row]);
  });

  test("a key thinks once saved; an endpoint's once one of its models answered a test, tools or not", () => {
    const withCheck = (check?: "ok" | "no_tools" | "failed") => ({
      provider: "custom",
      endpoint: {
        style: "openai" as const,
        baseURL: "https://api.example.com/v1",
        models: [
          { id: "a", check: "failed" as const },
          { id: "b", ...(check ? { check } : {}) },
        ],
      },
    });
    expect(keyThinks({ provider: "openai" })).toBe(true);
    expect(keyThinks(withCheck("ok"))).toBe(true);
    expect(keyThinks(withCheck("no_tools"))).toBe(true);
    expect(keyThinks(withCheck())).toBe(false);
    expect(keyThinks(withCheck("failed"))).toBe(false);
  });
});

describe("what an agent on a key thinks with, by name", () => {
  const t = ((key: string) => (key === "brain.auto.label" ? "Automático" : key)) as unknown as TFunction;
  test("on Automático, the maker of the key it runs on, as the right hand's panel names its key; else its model", () => {
    const status = { agents: [{ agentId: "iara", provider: "anthropic" }, { agentId: "otto" }] };
    expect(autoMakerOf(status, "iara")).toBe("anthropic");
    expect(apiModelName(t, "auto", undefined, autoMakerOf(status, "iara"))).toBe("Claude");
    // No key known yet (or no AI): the mode's own name.
    expect(apiModelName(t, "auto", undefined, autoMakerOf(status, "otto"))).toBe("Automático");
    expect(apiModelName(t, "auto", undefined, autoMakerOf(undefined, "iara"))).toBe("Automático");
    // A model picked by name keeps it.
    expect(apiModelName(t, "claude-sonnet-5-5", "Sonnet 5.5", "anthropic")).toBe("Sonnet 5.5");
    expect(apiModelName(t, "my-model", undefined, undefined)).toBe("my-model");
  });
});
