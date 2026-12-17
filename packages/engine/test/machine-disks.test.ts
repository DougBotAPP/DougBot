import { afterEach, expect, test } from "bun:test";
import type { MachineDisk } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { machineAccessText, ownComputersLine } from "../src";
import { disksLine, disksText, folderWords } from "../src/machine-disks";
import { type Fixture, setup } from "./fixtures";
import { connectedComputer } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as never;
});

const disks: MachineDisk[] = [
  { name: "HD 2", path: "/Volumes/HD 2", sizeGb: 2000, freeGb: 340 },
  { name: "WINDOWS", path: "/Volumes/WINDOWS", sizeGb: 500, freeGb: 0, readOnly: true },
];
const tools = { claude: true, codex: true, commands: true };

test("the agent reads where the other disks are, and which one of its folders isn't plugged in", () => {
  const text = machineAccessText({ name: "Mac", folders: [], disks, tools });
  expect(text).toContain('- "/Volumes/HD 2" (2000 GB)');
  expect(text).toContain('- "/Volumes/WINDOWS" (500 GB, read-only)');
  expect(text).toContain("ask for that disk, or the folder on it, with request_folder_access");
  // A disk allowed whole isn't asked for again; a folder on one leaves the rest of it to ask for.
  expect(disksText(disks, ["/volumes/hd 2"])).not.toContain("HD 2");
  expect(disksText(disks, ["/Volumes/HD 2/Projetos"])).toContain("HD 2");
  expect(disksText(disks, ["/Volumes/HD"])).toContain("HD 2");
  expect(folderWords("/Volumes/HD 2/Projetos", disks)).toBe("/Volumes/HD 2/Projetos");
  expect(folderWords("/Volumes/HD 3/Projetos", disks)).toContain("isn't connected now");
  // Unknown (an older runner) or none: nothing is said, and nothing is said to be missing.
  for (const none of [null, undefined, []]) expect(disksText(none, []) + disksLine(none)).toBe("");
  expect(folderWords("/Volumes/HD 3", null)).toBe("/Volumes/HD 3");
  expect(ownComputersLine([{ name: "Mac", os: "darwin", disks }])).toContain('"/Volumes/HD 2" (2000 GB)');
});

test("a computer's disks are kept from its hello and changed by a pong, whole", async () => {
  f = await setup({ machines: true });
  const { paired, runner } = await connectedComputer(f, { hello: { os: "darwin", disks } });
  const stored = async () => {
    const [m] = await f.db
      .select({ disks: schema.machines.disks })
      .from(schema.machines)
      .where(eq(schema.machines.id, paired.machineId));
    return m?.disks;
  };
  expect(await stored()).toEqual(disks);
  const plugged = { name: "SSD", path: "/Volumes/SSD", sizeGb: 1000, freeGb: 900 };
  await runner.frame({ type: "pong", at: 1, disks: [...disks, plugged] });
  expect(await stored()).toEqual([...disks, plugged]);
  // A pong with nothing new leaves them; everything unplugged is an empty list, never "unknown".
  await runner.frame({ type: "pong", at: 2 });
  expect(await stored()).toHaveLength(3);
  await runner.frame({ type: "pong", at: 3, disks: [] });
  expect(await stored()).toEqual([]);
});
