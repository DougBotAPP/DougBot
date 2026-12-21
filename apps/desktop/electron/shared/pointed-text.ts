interface PointedText {
  selection?: string;
  text?: string;
  label?: string;
}

export function pointedText(hit: PointedText): PointedText {
  if (hit.selection) return { selection: hit.selection.slice(0, 4000) };
  return { label: hit.label?.slice(0, 300), text: hit.text?.slice(0, 8000) };
}
