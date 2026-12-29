import { afterEach, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { ApiProvider, keys } from "@dougbot/client";
import { clearsText, statusEndNote } from "@dougbot/client/lib/presence";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { ActorWho, AgentAvatar, AgentWho } from "@/components/AgentAvatar";
import { OrgProvider } from "@/components/org-context";
import { useAgentPresence, usePersonPresence } from "@/hooks/usePresence";
import { endDougMoment, showThemeTurn, subscribeDougMoment } from "@/lib/doug-moments";
import { createStreamsStore } from "@/realtime/context";
import { RealtimeContext } from "@/realtime/live-context";
import { ADA_ID, ATLAS_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { makeServices, settle } from "./render";

afterEach(cleanup);

function setup() {
  const state = seedState();
  const api = createFakeApi(state);
  const { queryClient: qc, i18n } = makeServices(api);
  const me = state.me;
  const org = me?.organizations[0];
  if (!me || !org) throw Error("workspace missing");
  const streams = createStreamsStore();
  const view = (content: ReactNode, id = ORG_ID) => (
    <QueryClientProvider client={qc}>
      <ApiProvider client={api}>
        <I18nextProvider i18n={i18n}>
          <OrgProvider org={{ ...org, id }} me={me}>
            <RealtimeContext.Provider value={{ streams, connection: null }}>{content}</RealtimeContext.Provider>
          </OrgProvider>
        </I18nextProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
  return { qc, view, streams, api };
}

test("8dd29e9afe: an inline face follows changes to the text before it, including collapsible spaces", () => {
  const { view } = setup();
  for (const actor of [false, true]) {
    const show = (lead: string) =>
      view(
        <p>
          {lead}
          {actor ? (
            <ActorWho actor={{ type: "agent", id: ADA_ID }} name="Ada" />
          ) : (
            <AgentWho agentId={ADA_ID} name="Ada" />
          )}
        </p>,
      );
    const app = render(show(" "));
    for (const lead of [" ", "sent ", " \t\n", "\u00a0", "\r\f"]) {
      app.rerender(show(lead));
      expect(app.container.querySelector(".ac-who")?.hasAttribute("data-lead")).toBe(!/[^ \t\n\r\f]/.test(lead));
    }
    app.unmount();
  }
});

test("aa5fb50ec0: presence badges are opt-in regardless of avatar size or live state", async () => {
  const { view, streams } = setup();
  for (const size of ["xs", "sm", "md"] as const) {
    const app = render(
      view(
        [true, false].map((flag) => (
          <div key={String(flag)} data-badge={String(flag)}>
            <AgentAvatar name="Ada" size={size} agentId={ADA_ID} presence={flag} />
          </div>
        )),
      ),
    );
    await settle();
    const check = () => {
      for (const flag of [true, false])
        expect(app.container.querySelectorAll(`[data-badge="${flag}"] .ac-avatar__badge`)).toHaveLength(Number(flag));
    };
    check();
    act(() => {
      streams.expect("channel", size, [ADA_ID]);
    });
    check();
    app.unmount();
  }
});

test("changing an avatar's id or channel cannot finish a reply for its new target", async () => {
  for (const change of ["agent", "conversation"]) {
    const { view, streams } = setup();
    streams.expect("one", "m", [ADA_ID]);
    const show = (agent: string, channel: string) => view(<AgentAvatar agentId={agent} channelId={channel} name="A" />);
    const app = render(show(ADA_ID, "one"));
    await settle();
    const face = () => app.container.querySelector(".ac-avatar");
    expect(face()?.getAttribute("data-state")).toBe("thinking");
    app.rerender(change === "agent" ? show(ATLAS_ID, "one") : show(ADA_ID, "two"));
    await settle();
    expect(face()?.getAttribute("data-state")).toBe("idle");
    expect(face()?.getAttribute("data-estado")).not.toBe("terminou");
    app.unmount();
  }
});

function Reader({ id }: { id: string }) {
  const agent = useAgentPresence(id);
  const person = usePersonPresence(id);
  return (
    <span data-id={id}>
      {agent?.presence ?? "-"}/{person?.presence ?? "-"}
    </span>
  );
}
const queries = [keys.agentStatus, keys.aiStatus, keys.people];

test("one observer per list, no stale identities on cache removal, and no refresh on logout", async () => {
  for (const n of [1, 32]) {
    const { qc, api, view } = setup();
    const people = spyOn(api.orgs, "people");
    const ids = Array.from({ length: n }, (_, i) => String(i));
    const tree = ids.map((id) => <Reader key={id} id={id} />);
    const populate = (org: string, working: boolean) => {
      qc.setQueryData(keys.people(org), [{ userId: "0", presence: working ? "busy" : "away" }]);
      qc.setQueryData(keys.agentStatus(org), [{ agentId: "0", presence: "online", working }]);
      qc.setQueryData(keys.aiStatus(org), { agents: [] });
    };
    const counts = (org: string) =>
      queries.map(
        (key) =>
          qc
            .getQueryCache()
            .find({ queryKey: key(org) })
            ?.getObserversCount() ?? 0,
      );
    populate("one", true);
    const app = render(view(tree, "one"));
    const first = () => app.container.querySelector("[data-id='0']")?.textContent;
    expect(first()).toBe("working/busy");
    expect(counts("one")).toEqual([1, 1, 1]);
    populate("two", false);
    app.rerender(view(tree, "two"));
    expect(counts("one")).toEqual([0, 0, 0]);
    expect(first()).toBe("online/away");
    for (const working of [true, false]) {
      act(() => qc.clear());
      await settle();
      expect(first()).toBe("-/-");
      expect(qc.getQueryCache().getAll()).toHaveLength(0);
      expect(people).toHaveBeenCalledTimes(0);
      act(() => populate("two", working));
      await waitFor(() => expect(first()).toBe(working ? "working/busy" : "online/away"));
      expect(counts("two")).toEqual([1, 1, 1]);
    }
    app.unmount();
    expect(counts("two")).toEqual([0, 0, 0]);
    qc.clear();
  }
});

test("adding a reader to stale shared lists refreshes once and keeps fresh lists untouched", async () => {
  for (const age of [0, 20000, 60000]) {
    const { qc, api, view } = setup();
    const calls = [spyOn(api.agents, "statuses"), spyOn(api.agents, "aiStatus"), spyOn(api.orgs, "people")];
    const app = render(view(<Reader id="a" />));
    await settle();
    expect(calls.map((c) => c.mock.calls.length)).toEqual([1, 1, 1]);
    act(() => {
      for (const key of queries) {
        const k = key(ORG_ID);
        qc.setQueryData(k, qc.getQueryData(k), { updatedAt: Date.now() - age });
      }
    });
    app.rerender(
      view(
        <>
          <Reader id="a" />
          <Reader id="b" />
          <Reader id="c" />
        </>,
      ),
    );
    await settle();
    expect(calls.map((c) => c.mock.calls.length)).toEqual([
      1 + Number(age > 15000),
      1 + Number(age > 30000),
      1 + Number(age > 30000),
    ]);
    app.unmount();
    qc.clear();
  }
});

test("a real completion reaches other faces of the same workspace but no other agent or workspace", async () => {
  const { view, streams } = setup();
  const faces = (
    [
      [ADA_ID, "one"],
      [ADA_ID, "two"],
      [ATLAS_ID, "two"],
    ] as const
  ).map(([id, channel]) => <AgentAvatar key={`${id}-${channel}`} agentId={id} channelId={channel} name={id} />);
  const app = render(view(faces));
  const finished = () =>
    Array.from(app.container.querySelectorAll(".ac-avatar"), (el) => el.getAttribute("data-estado") === "terminou");
  for (const [id, expected] of [
    [ADA_ID, [true, true, false]],
    [ATLAS_ID, [false, false, true]],
  ] as const) {
    app.rerender(view(faces, id));
    act(() => {
      streams.expect("one", "m", [id]);
    });
    if (id === ATLAS_ID)
      act(() => {
        streams.expect("two", "m2", [id]);
      });
    await settle();
    expect(finished()).toEqual([false, false, false]);
    act(() => {
      streams.sweep(Date.now() + 100000);
    });
    await settle();
    expect(finished()).toEqual([...expected]);
  }
});

test("changes to an unrelated agent or person do not render another reader", async () => {
  const { qc, view } = setup();
  let renders = 0;
  function Count() {
    const shown = useAgentPresence(ADA_ID);
    const person = usePersonPresence("user");
    renders++;
    return (
      <span>
        {shown?.presence}/{person?.presence}
      </span>
    );
  }
  const set = (other: boolean) => {
    qc.setQueryData(keys.people(ORG_ID), [
      { userId: "user", presence: "away" },
      { userId: "other", presence: other ? "busy" : "away" },
    ]);
    qc.setQueryData(keys.agentStatus(ORG_ID), [
      { agentId: ADA_ID, presence: "online" },
      { agentId: ATLAS_ID, working: other },
    ]);
    qc.setQueryData(keys.aiStatus(ORG_ID), {
      agents: [
        { agentId: ADA_ID, state: "ready" },
        { agentId: ATLAS_ID, state: other ? "no_ai" : "ready" },
      ],
    });
  };
  set(false);
  const app = render(view(<Count />));
  await settle();
  const first = renders;
  for (const working of [true, false, true]) {
    act(() => set(working));
    await settle();
    expect(renders).toBe(first);
    expect(app.container.textContent).toBe("online/away");
  }
});

test("6f13f80608: an indefinite status addresses its owner only, while everyone sees an explicit expiry", () => {
  const { i18n } = makeServices(createFakeApi(seedState()));
  for (const language of ["pt-BR", "en", "es", "fr", "de"]) {
    const t = i18n.getFixedT(language);
    for (const own of [false, true]) {
      expect(statusEndNote(t, language, null, own)).toBe(own ? t("presence.untilChanged") : null);
      for (const days of [1, 3, 14]) {
        const until = new Date(Date.now() + days * 86400000).toISOString();
        expect(statusEndNote(t, language, until, own)).toBe(clearsText(t, language, until));
      }
    }
  }
});

test("explicit static faces never turn on live status subscriptions", async () => {
  const { qc, view } = setup();
  for (const size of ["xs", "md", "xl"] as const) {
    const app = render(view(<AgentAvatar agentId={ADA_ID} name="A" state="sleeping" size={size} presence="offline" />));
    await settle();
    const face = app.container.querySelector(".ac-avatar");
    expect(face?.getAttribute("data-state")).toBe("sleeping");
    expect(face?.querySelector(".ac-avatar__badge")).not.toBeNull();
    for (const key of queries)
      expect(
        qc
          .getQueryCache()
          .find({ queryKey: key(ORG_ID) })
          ?.getObserversCount() ?? 0,
      ).toBe(0);
    app.unmount();
  }
});

test("two subscriptions to the same theme callback survive a release in either order", () => {
  for (const index of [0, 1]) {
    let count = 0;
    const read = () => {
      count++;
    };
    const stops = [subscribeDougMoment(read), subscribeDougMoment(read)];
    try {
      showThemeTurn(true);
      stops[index]?.();
      showThemeTurn(false);
      expect(count).toBe(2);
    } finally {
      for (const stop of stops) stop();
      endDougMoment();
    }
    expect(count).toBe(2);
  }
});
