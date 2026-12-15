import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import {
  addFileVersion,
  aroundTerm,
  createFileArtifact,
  groundImpactBlock,
  type ImpactReader,
  traceChange,
  traceText,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });

/** The Café Aurora's week: a poster, a scheduled e-mail, an invitation already out and the shop's own opening. */
async function cafe() {
  f = await setup();
  const reader: ImpactReader = {
    actor: { type: "agent", agentId: f.agent.id, channelId: f.general.id },
    orgId: f.org.id,
    channelId: f.general.id,
    personId: f.owner.id,
  };
  const bytes = (text: string) => new TextEncoder().encode(text);
  const poster = await createFileArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
    title: "Cartaz Oficina de coado 14h",
    name: "cartaz.txt",
    contentType: "text/plain",
    channelId: f.general.id,
    bytes: bytes("Oficina de coado, sábado às 14h"),
  });
  await addFileVersion(f.artifactDeps, person(f.owner.id), f.org.id, poster.id, {
    name: "cartaz.txt",
    contentType: "text/plain",
    bytes: bytes("Oficina de coado, sábado às 14h, na loja"),
  });
  const [mail] = await f.db
    .insert(schema.routines)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      name: "E-mail da oficina",
      prompt: "Mande o e-mail: Oficina de coado no sábado às 14h.",
      target: { type: "channel", channelId: f.general.id },
      triggerType: "schedule",
      timezone: "UTC",
      nextRunAt: new Date("2026-12-18T12:00:00Z"),
      createdByUserId: f.owner.id,
    })
    .returning();
  const [invite, hidden] = await f.db
    .insert(schema.teamActions)
    .values([
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        source: "approval",
        tool: "mail_send",
        summary: "Convite enviado: Oficina de coado sábado às 14h",
      },
      // Nowhere anyone reads: never found, never shown.
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: null,
        source: "tool",
        tool: "mail_send",
        summary: "Lista às 14h",
      },
    ])
    .returning();
  return { reader, poster, mail: mail!, invite: invite!, hidden: hidden! };
}

describe("trace_change: where the old value is still used", () => {
  test("finds the file, the schedule and what went out, with the words around it", async () => {
    const { reader, poster, mail, invite, hidden } = await cafe();
    const found = await traceChange(f.artifactDeps, reader, { old: "14h", about: "Oficina de coado" });
    expect(found.files.map((x) => x.id)).toContain(poster.id);
    expect(found.schedules).toEqual([
      expect.objectContaining({ id: mail.id, nextRunAt: "2026-12-18T12:00:00.000Z", active: true }),
    ]);
    expect(found.schedules[0]?.snippet).toContain("às 14h");
    expect(found.sent.map((x) => x.id)).toEqual([invite.id]);
    expect(found.sent.map((x) => x.id)).not.toContain(hidden.id);
    const text = traceText(found, "14h");
    expect(text).toContain(`[${invite.id}]`);
    expect(text).toContain("never edit these, only prepare a correction");
    expect(text).toContain('goes in "kept"');
  });

  test("says so when nothing uses it", async () => {
    const { reader } = await cafe();
    const found = await traceChange(f.artifactDeps, reader, { old: "R$ 999" });
    expect(traceText(found, "R$ 999")).toContain("Nothing visible here");
  });

  test("the words around a match, cut at both ends", () => {
    expect(aroundTerm(`${"a".repeat(100)} às 14h ${"b".repeat(100)}`, "14H", 5)).toBe("…a às 14h bbbb…");
    expect(aroundTerm("nada", "14h")).toBeNull();
  });
});

describe("groundImpactBlock: what a block names is real and its status the server's", () => {
  test("statuses come from what was found, whatever the agent wrote", async () => {
    const { reader, poster, mail, invite } = await cafe();
    const spec = {
      parts: [
        {
          type: "impact_review",
          name: "ajustes",
          subject: "Oficina de coado",
          from: "14h",
          to: "16h",
          items: [
            { id: "cartaz", title: "Cartaz", ref: { file: poster.id }, status: "sent" },
            { id: "email", title: "E-mail", ref: { schedule: mail.id } },
            { id: "convite", title: "Convite", ref: { sent: invite.id }, status: "file" },
          ],
          kept: [{ id: "loja", title: "Abertura da loja", why: "Outro evento às 14h" }],
        },
      ],
    };
    const grounded = (await groundImpactBlock(f.artifactDeps, reader, spec)) as typeof spec;
    const items = grounded.parts[0]!.items as { status: string; at?: string }[];
    expect(items.map((x) => x.status)).toEqual(["file", "scheduled", "sent"]);
    expect(items[1]?.at).toBe("2026-12-18T12:00:00.000Z");
    // The spec the agent sent is left as it was.
    expect(spec.parts[0]!.items[0]!.status).toBe("sent");
  });

  test("a reference nobody here can see is refused", async () => {
    const { reader, hidden } = await cafe();
    const spec = {
      parts: [
        {
          type: "impact_review",
          name: "ajustes",
          subject: "x",
          from: "14h",
          to: "16h",
          items: [{ id: "a", title: "Lista", ref: { sent: hidden.id } }],
        },
      ],
    };
    await expect(groundImpactBlock(f.artifactDeps, reader, spec)).rejects.toThrow(/can't see it/);
  });

  test("an x-ray's art is read at its version and its message evidence checked", async () => {
    const { reader, poster } = await cafe();
    const spec = {
      parts: [
        {
          type: "art_xray",
          name: "raio",
          artifactId: poster.id,
          facts: [
            {
              id: "hora",
              label: "Horário",
              value: "14h",
              status: "contradictory",
              evidence: [{ ref: { message: "0190a1b2-0000-7000-8000-00000000dead" } }],
              fix: "16h",
            },
          ],
        },
      ],
    };
    await expect(groundImpactBlock(f.artifactDeps, reader, spec)).rejects.toThrow(/evidence\[0\]\.ref\.message/);
    spec.parts[0]!.facts[0]!.evidence = [{ ref: { file: poster.id } } as never];
    const grounded = (await groundImpactBlock(f.artifactDeps, reader, spec)) as {
      parts: { version: number; draft: boolean }[];
    };
    expect(grounded.parts[0]).toMatchObject({ version: 2, draft: true });
  });

  test("a detail comes back only from a version the file has, and current is its latest", async () => {
    const { reader, poster } = await cafe();
    const restore = (from: number) => ({
      parts: [
        {
          type: "version_restore",
          name: "voltar",
          artifactId: poster.id,
          current: 9,
          details: [{ id: "local", label: "Local", from, was: "sem local", now: "na loja" }],
        },
      ],
    });
    const grounded = (await groundImpactBlock(f.artifactDeps, reader, restore(1))) as { parts: { current: number }[] };
    expect(grounded.parts[0]?.current).toBe(2);
    await expect(groundImpactBlock(f.artifactDeps, reader, restore(5))).rejects.toThrow(/isn't an earlier version/);
  });

  test("a spec without impact parts comes back untouched", async () => {
    const { reader } = await cafe();
    const spec = { parts: [{ type: "text", text: "oi" }] };
    expect(await groundImpactBlock(f.artifactDeps, reader, spec)).toBe(spec);
  });
});
