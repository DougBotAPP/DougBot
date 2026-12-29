/** Append to a locally owned bucket. Copying its entire prefix on each append makes a large group quadratic. */
export function addToGroup<K, V>(groups: Map<K, V[]>, key: K, value: V) {
  const values = groups.get(key);
  if (values) values.push(value);
  else groups.set(key, [value]);
}

/** Preserve encounter order. Undefined drops the row, null can be a real group (uncategorized channels). */
export function groupBy<T, K>(rows: Iterable<T>, keyOf: (row: T) => K | undefined) {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key !== undefined) addToGroup(groups, key, row);
  }
  return groups;
}
