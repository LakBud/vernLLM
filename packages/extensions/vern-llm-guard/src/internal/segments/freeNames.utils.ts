/**
 * Gives each name once: a name asked for again gets a number. The next number of each name is kept,
 * so many of one name cost no more than as many different ones.
 */
export function freeNames(taken: Set<unknown> = new Set()): (name: string) => string {
  const next = new Map<string, number>();
  return (name) => {
    let free = name;
    let count = next.get(name) ?? 2;
    while (taken.has(free)) free = `${name} (${count++})`;
    next.set(name, count);
    taken.add(free);
    return free;
  };
}
