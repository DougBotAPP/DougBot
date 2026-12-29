import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { useSkillAction } from "@dougbot/client";
import { SKILL_ZIP_BYTES } from "@dougbot/client/lib/files";
import { useSkillInstall } from "@dougbot/client/lib/skill-install";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { TFunction } from "i18next";

afterEach(cleanup);

const link = "https://github.com/acme/one";
const other = "https://github.com/acme/two";
type Action = ReturnType<typeof useSkillAction>;
type Variables = Parameters<Action["mutate"]>[0];
const t = ((key: string) => key) as TFunction;

function setup(agentId?: string, personal = false) {
  const calls: Variables[] = [];
  const done: unknown[] = [];
  const action = {
    isPending: false,
    reset() {},
    mutate: (input: Variables, callbacks?: { onSuccess?: (value: unknown) => void }) => {
      calls.push(input);
      if (input.type === "import" && "url" in input.input)
        callbacks?.onSuccess?.({ choices: [{ path: "a" }, { path: "b" }], skipped: [{ path: "c" }], via: "github" });
    },
  } as unknown as Action;
  const hook = renderHook(() =>
    useSkillInstall(action, t, "en", {
      initialUrl: link,
      agentId,
      personal,
      done: (v) => done.push(v),
      many: (n) => done.push(n),
    }),
  );
  return { hook, current: () => hook.result.current, calls, done };
}

test("3bf964d2ec — a live card's checked agent follows only the original link and never the preview", () => {
  for (const id of [undefined, "live"])
    for (const url of [link, other])
      for (const on of [true, false])
        for (const personal of [true, false]) {
          const { hook, current, calls } = setup(id, personal);
          act(() => {
            current().setUrl(` ${url} `);
            current().setTurnOn(on);
            current().read(url, true);
          });
          const scope = personal ? { personal: true } : {};
          expect(calls[0]).toEqual({ type: "import", input: { url, list: true, ...scope } });
          expect(current().forCard).toBe(!!id && url === link);
          act(() => {
            current().pick(["b"], true);
            current().pick(["a", "not-a-choice"], true);
          });
          act(() => current().github());
          const forAgentId = on && url === link ? id : undefined;
          expect(calls[1]).toEqual({ type: "importPicked", url, paths: ["a", "b"], forAgentId, ...scope });
          act(() => current().setUrl(url));
          expect(current().selection).toBeNull();
          expect(current().picked.size).toBe(0);
          act(() => current().github());
          expect(calls[2]).toEqual({ type: "import", input: { url, ...(forAgentId ? { forAgentId } : {}), ...scope } });
          hook.unmount();
        }
});

test("6af9efca75 — oversized files are never read, cancellation isolates progress across reads and retries", async () => {
  for (const reject of [true, false]) {
    const { hook, current, calls } = setup();
    let reads = 0;
    const load = async () => {
      reads++;
      return "zip";
    };
    await act(async () => await current().zip(SKILL_ZIP_BYTES + 1, load));
    expect(reads).toBe(0);
    let complete = () => {};
    const pending = new Promise<string>((resolve, fail) => {
      complete = () => (reject ? fail(Error("old file")) : resolve("old"));
    });
    let old: Promise<void> | undefined;
    act(() => {
      old = current().zip(1, () => pending);
    });
    act(() => current().cancel());
    await act(async () => await current().zip(SKILL_ZIP_BYTES, load));
    expect(current().busy).toBe(true);
    const first = calls[0];
    if (first?.type !== "import") throw Error("expected an upload");
    act(() => first.upload?.onProgress?.(0.5));
    await act(async () => {
      complete();
      await old;
    });
    expect(current().error).toBeNull();
    expect(current().sending).toBe(0.5);
    expect(current().step).toBe("skills.zipSending");
    expect(calls.length).toBe(1);
    act(() => current().cancel());
    expect(first.upload?.signal?.aborted).toBe(true);
    expect(current().busy).toBe(false);
    await act(async () => await current().zip(undefined, load));
    act(() => first.upload?.onProgress?.(1));
    expect(current().sending).toBe(0);
    const second = calls[1];
    if (second?.type !== "import") throw Error("expected a retry");
    hook.unmount();
    expect(second.upload?.signal?.aborted).toBe(true);
  }
});

test("writing trims identifiers, preserves the body and rejects each missing field", () => {
  const form = { name: "  name ", description: " desc  ", body: "  code\n" };
  for (const personal of [true, false]) {
    const { hook, current, calls } = setup(undefined, personal);
    for (const field of Object.keys(form)) act(() => current().write({ ...form, [field]: "  " }));
    expect(calls).toHaveLength(0);
    act(() => current().write(form));
    expect(calls).toEqual([
      {
        type: "create",
        input: { name: "name", description: "desc", body: form.body, ...(personal ? { personal: true } : {}) },
      },
    ]);
    hook.unmount();
  }
});
