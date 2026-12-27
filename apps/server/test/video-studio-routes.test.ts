import { afterEach, expect, test } from "bun:test";
import { createHttpApi } from "@dougbot/client/api/http-client";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let server: TestServer;
afterEach(async () => server?.close());

test("the web/mobile client creates and stops a private production, never chooses its own prices or approvals", async () => {
  server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const person = browser(server);
  await signUp(person, "studio@example.com");
  const { orgId } = await seedOrg(person);
  const path = `/api/app/organizations/${orgId}/video-studio`;
  const { studio } = createHttpApi({
    headers: () => ({ cookie: person.cookie(), "x-dougbot-client": "mobile" }),
    fetch: async (url, init) => server.app.request(url, init),
  });
  if (!studio) throw new Error("Missing studio");
  const input = {
    brief: "Two shots",
    aspect: "16:9" as const,
    language: "en" as const,
    preference: "economy" as const,
    mode: "plan" as const,
    remember: false,
    bible: "",
    sources: [],
    count: 2,
    client: "Horta",
  };
  const project = await studio.create(orgId, input);
  expect(project.stage).toBe("planning");
  expect((await studio.list(orgId))[0]?.id).toBe(project.id);
  expect(await studio.get(orgId, project.id)).toEqual(project);
  const stopped = await studio.act(orgId, project.id, project.revision, { kind: "stop" });
  expect(stopped.stage).toBe("stopped");
  const illegal = await person(path, { method: "POST", json: { ...input, prices: [], stage: "approved" } });
  expect(illegal.status).toBe(400);
  const duplicate = await person(`${path}/${project.id}`, {
    method: "POST",
    json: { revision: 1, action: { kind: "stop" } },
  });
  expect(duplicate.status).toBe(409);
  const fake = await person(`${path}/${project.id}`, {
    method: "POST",
    json: { revision: 2, action: { kind: "produce", credits: 0, approved: true } },
  });
  expect(fake.status).toBe(400);
  expect((await browser(server)(path)).status).toBe(401);
});
