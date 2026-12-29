import { type AppManifestV1, createArtifact, publishAppRelease, saveLocalApp } from "../src";
import type { Fixture } from "./fixtures";

export async function installApp(f: Fixture, manifest: AppManifestV1) {
  const deps = { db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps },
    orgId = f.org.id,
    userId = f.owner.id;
  const actor = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id };
  const src = await createArtifact(f.artifactDeps, actor, orgId, {
    title: "Page",
    channelId: f.general.id,
    content: { kind: "html", html: "<p>App</p>" },
  });
  const { app } = await saveLocalApp(deps, userId, orgId, { artifactId: src.id, manifest });
  const appId = app.id;
  const release = await publishAppRelease(deps, userId, orgId, appId, {
    slug: "my-app",
    visibility: "public",
    allowAnonInbox: true,
    acknowledgeWarnings: true,
  });
  return { f, deps, orgId, appId, userId, src, actor, release };
}
