const samples = 12;
const spokes = Array.from({ length: 2 * samples }, (_, index) => {
  const angle = (index * Math.PI) / samples;
  return {
    x: Math.cos(angle),
    y: Math.sin(angle),
    age: index % samples,
    corner: 5 * Math.sin(2 * angle) ** 2,
    crest: 7 + 4 * Math.cos(6 * angle) + 2 * Math.sin(4 * angle),
  };
});

export const replyThreshold = 0.035;

export function voiceActivity() {
  let speakingUntil = 0;
  return (now: number, output: number, input: number, muted: boolean) => {
    const replying = output > replyThreshold;
    const microphone = muted ? 0 : input;
    if (replying) speakingUntil = now + 280;
    else if (microphone > 0.12) speakingUntil = 0;
    return {
      speaking: now < speakingUntil,
      level: replying ? output : Math.max(output, microphone),
      clear: muted && !replying,
    };
  };
}

export function voiceContour() {
  const envelope = new Float32Array(samples);
  let quiet = samples;
  function draw() {
    const points = spokes.map(({ x, y, age, crest, corner }) => {
      const radius = 35 + corner + Math.min(13 - corner, crest) * (envelope[age] ?? 0);
      return { x: x * radius, y: y * radius };
    });
    const segments = points.map((point, index) => {
      const next = points[(index + 1) % points.length] ?? point;
      const middle = `${((point.x + next.x) / 2).toFixed(2)} ${((point.y + next.y) / 2).toFixed(2)}`;
      return { middle, curve: `Q${point.x.toFixed(2)} ${point.y.toFixed(2)} ${middle}` };
    });
    return `M${segments.at(-1)?.middle ?? ""}${segments.map(({ curve }) => curve).join("")}Z`;
  }
  const initial = draw();
  return {
    initial,
    clear() {
      if (quiet >= samples) return;
      envelope.fill(0);
      quiet = samples;
      return initial;
    },
    push(level: number) {
      const power = Number.isFinite(level) ? Math.min(1, Math.max(0, level * 1.8)) : 0;
      if (!power && quiet >= samples) return;
      quiet = power ? 0 : quiet + 1;
      envelope.copyWithin(1, 0, samples - 1);
      envelope[0] = power;
      return draw();
    },
  };
}
