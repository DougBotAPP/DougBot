import { expect, test } from "bun:test";
import { Hono } from "hono";
import { readOnlyWhileDeleting } from "../src/routes/app/context";

/** A database that may not be read: the guard must decide without it. */
const unread = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was read");
    },
  },
);

function guarded() {
  const app = new Hono();
  app.onError((error, c) => c.text(error.message, 500));
  // As `app.ts` mounts it, in front of every route of a workspace.
  app.use("/organizations/:orgId/*", readOnlyWhileDeleting({ auth: {} as never, db: unread as never }));
  app.all("/organizations/:orgId/*", (c) => c.text("reached"));
  return app;
}

const orgId = "0193a2b4-0000-7000-8000-000000000000";
const channelId = "0193a2b4-0000-7000-8000-000000000001";

test("what stays open while a workspace is deleted goes straight on: its standing isn't read for it", async () => {
  const app = guarded();
  for (const path of [`channels/${channelId}/read`, `threads/${channelId}/read`, "me/status", "dms", "deletion"]) {
    const res = await app.request(`/organizations/${orgId}/${path}`, { method: "POST" });
    expect([path, res.status, await res.text()]).toEqual([path, 200, "reached"]);
  }
});

test("any other change still reads the workspace's standing first, and a read never does", async () => {
  const app = guarded();
  const write = await app.request(`/organizations/${orgId}/channels/${channelId}/messages`, { method: "POST" });
  expect([write.status, await write.text()]).toEqual([500, "the database was read"]);
  const read = await app.request(`/organizations/${orgId}/channels/${channelId}/messages`);
  expect([read.status, await read.text()]).toEqual([200, "reached"]);
});
