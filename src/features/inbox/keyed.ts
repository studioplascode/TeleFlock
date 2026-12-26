/**
 * The Inbox question the number keys answer, which is the one that shows its numbers: the one with the focus in it, else
 * the one J / K went to (`selected`), else the top one. Only while its answers are on screen (`seen`): no key answers a
 * question out of sight, nor another one than that with the focus in it.
 */
export function keyedQuestion(keys: readonly string[], at: { focused: string | null; selected: string | null; seen: ReadonlySet<string> }): string | undefined {
  const { focused, selected, seen } = at;
  if (focused !== null && keys.includes(focused)) return seen.has(focused) ? focused : undefined;
  if (selected !== null && keys.includes(selected) && seen.has(selected)) return selected;
  return keys.find((k) => seen.has(k));
}
