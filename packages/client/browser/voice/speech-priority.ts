export class SpeechWait {
  private last = -Infinity;
  private quietSince = -Infinity;
  private listening = false;

  start() {
    this.listening = true;
    this.quietSince = -Infinity;
  }

  finish() {
    this.listening = false;
  }

  sample(now: number, input: number, output: number) {
    if (!this.listening) return;
    if (output > 0.035 && input < 0.105) {
      this.finish();
      return;
    }
    if (now - this.last > 120 || now < this.last) this.quietSince = -Infinity;
    this.last = now;
    if (input >= 0.07) {
      this.quietSince = -Infinity;
      return;
    }
    if (!Number.isFinite(this.quietSince)) this.quietSince = now;
    const elapsed = now - this.quietSince;
    if (elapsed >= 15000) {
      this.finish();
      return;
    }
    if (elapsed >= 4000) return "slow" as const;
    if (elapsed >= 480) return "waiting" as const;
  }
}

export class SpeechPriority {
  private floor = 0;
  private last = -Infinity;
  private onset = -Infinity;
  private release = -Infinity;
  private playingUntil = -Infinity;

  sample(now: number, input: number, output: number) {
    if (now - this.last > 120 || now < this.last) {
      this.onset = -Infinity;
      this.release = -Infinity;
      this.playingUntil = -Infinity;
    }
    this.last = now;
    if (output > 0.035) this.playingUntil = now + 240;
    if (now >= this.playingUntil) {
      this.floor += (Math.min(input, 0.24) - this.floor) * (input < this.floor ? 0.18 : 0.04);
      this.onset = -Infinity;
      this.release = -Infinity;
      return false;
    }
    if (input >= Math.max(0.105, this.floor * 2.2, output * 0.18)) {
      if (!Number.isFinite(this.onset)) this.onset = now;
      if (now - this.onset >= 26) this.release = now + 220;
    } else {
      this.onset = -Infinity;
    }
    return now < this.release;
  }
}
