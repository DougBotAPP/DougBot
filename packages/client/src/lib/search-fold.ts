/** Search by code units as before. Printable ASCII never needs canonical decomposition. */
export function norm(text: string) {
  const lower = text.toLowerCase();
  return /^[ -~]*$/.test(lower) ? lower : lower.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}
