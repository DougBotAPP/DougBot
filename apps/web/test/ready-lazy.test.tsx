import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { Suspense } from "react";
import { allReady, readyLazy } from "@/lib/ready-lazy";

afterEach(cleanup);

test("a part whose file is here draws in the same render, never through its skeleton", async () => {
  const Page = readyLazy(async () => ({ default: ({ name }: { name: string }) => <p>{name}</p> }));
  await Page.ready();
  expect(Page.ready()).toBeNull();
  const seen: string[] = [];
  const Skeleton = () => {
    seen.push("skeleton");
    return null;
  };
  const view = render(
    <Suspense fallback={<Skeleton />}>
      <Page name="Ada" />
    </Suspense>,
  );
  expect(view.container.textContent).toBe("Ada");
  expect(seen).toEqual([]);
});

test("one still on its way shows the skeleton, then the page", async () => {
  let arrive: (m: { default: () => React.ReactNode }) => void = () => {};
  const Page = readyLazy(() => new Promise<{ default: () => React.ReactNode }>((done) => (arrive = done)));
  const view = render(
    <Suspense fallback={<i>skeleton</i>}>
      <Page />
    </Suspense>,
  );
  expect(view.container.textContent).toBe("skeleton");
  await act(async () => arrive({ default: () => <p>page</p> }));
  expect(view.container.textContent).toBe("page");
});

test("a file that doesn't load is left to its boundary, and asked for again", async () => {
  let asked = 0;
  const Page = readyLazy(async () => {
    if (++asked === 1) throw new Error("gone");
    return { default: () => <p>page</p> };
  });
  await Page.ready();
  expect(Page.ready()).not.toBeNull();
  await act(async () => {});
  expect(Page.ready()).toBeNull();
});

test("an opening waits for its parts only so long, and not at all when they are here", async () => {
  expect(allReady([null, null])).toBeNull();
  const never = new Promise<void>(() => {});
  await allReady([never, null], 5);
  let late = false;
  setTimeout(() => (late = true), 1_000);
  await allReady([Promise.resolve()], 60_000);
  expect(late).toBe(false);
});
