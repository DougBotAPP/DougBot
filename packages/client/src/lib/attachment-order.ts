/** Move the picked file in the current list. An upload can replace a row between the click and the update. */
export function moveAttachment<T>(files: T[], key: string, by: -1 | 1, keyOf: (file: T) => string): T[] {
  const index = files.findIndex((file) => keyOf(file) === key);
  const picked = files[index];
  const neighbor = files[index + by];
  if (!picked || !neighbor) return files;
  const next = [...files];
  next[index] = neighbor;
  next[index + by] = picked;
  return next;
}
