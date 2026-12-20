import { randomUUID } from "node:crypto";
import type { ScreenHitRect } from "./screen-hit";

export type Crop = { png: Buffer; thumbnail: string; sample: Buffer };
type Destination = { server: string; orgId: string; agentId: string };
type Snapshot = { id: string; key: string; expires: number; before: Crop[]; after?: Crop[] };
const MAX_AGE = 120_000;

function signature(target: Destination, rects: ScreenHitRect[]) {
  return JSON.stringify([
    target.server,
    target.orgId,
    target.agentId,
    rects.map((rect) => [rect.x, rect.y, rect.width, rect.height]),
  ]);
}

export function changedPercent(before: Buffer, after: Buffer) {
  if (before.length !== after.length || !before.length || before.length % 4) throw "incompatible_crops";
  let changed = 0;
  for (let offset = 0; offset < before.length; offset += 4) {
    for (let channel = offset; channel < offset + 3; channel++) {
      if (Math.abs(Number(before[channel]) - Number(after[channel])) > 18) {
        changed++;
        break;
      }
    }
  }
  return Math.round((changed * 4000) / before.length) / 10;
}

export class PointerReview {
  private current?: Snapshot;
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;

  constructor(private readonly now = Date.now) {}

  clear(id?: string) {
    if (id && id !== this.current?.id) return;
    clearTimeout(this.timer);
    this.current = undefined;
    this.revision++;
  }

  private get(id: string, key: string) {
    const snapshot = this.current;
    if (!snapshot || snapshot.id !== id || snapshot.key !== key || snapshot.expires <= this.now())
      throw "review_expired";
    return snapshot;
  }

  async capture(target: Destination, rects: ScreenHitRect[], previous: string | null, read: () => Promise<Crop[]>) {
    if (!rects.length || rects.length > 5) throw "bad_crops";
    const key = signature(target, rects);
    const prior = previous ? this.get(previous, key) : undefined;
    const revision = ++this.revision;
    const crops = await read();
    if (revision !== this.revision || crops.length !== rects.length || (prior && prior.expires <= this.now()))
      throw "review_expired";
    const id = randomUUID();
    const expires = prior?.expires ?? this.now() + MAX_AGE;
    const before = prior?.before ?? crops;
    const items = before.map((crop, index) => {
      const after = prior && crops[index];
      return {
        before: crop.thumbnail,
        ...(after ? { after: after.thumbnail, changed: changedPercent(crop.sample, after.sample) } : {}),
      };
    });
    this.current = { id, key, expires, before, ...(prior ? { after: crops } : {}) };
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.clear(id), expires - this.now());
    this.timer.unref();
    return { id, expires, items };
  }

  images(id: string, target: Destination, rects: ScreenHitRect[]) {
    const snapshot = this.get(id, signature(target, rects));
    return snapshot.before.flatMap((crop, index) => {
      const next = snapshot.after?.[index];
      const name = `selection-${index + 1}`;
      return next
        ? [
            { name: `${name}-before.png`, bytes: crop.png },
            { name: `${name}-after.png`, bytes: next.png },
          ]
        : [{ name: `${name}.png`, bytes: crop.png }];
    });
  }
}
