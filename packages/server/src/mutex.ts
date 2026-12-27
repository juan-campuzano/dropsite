/**
 * Runs async work one at a time per key, in arrival order. It is the
 * `SiteLock` of a deployment with one server process, such as Docker.
 */
export function createKeyedMutex() {
  const tails = new Map<string, Promise<unknown>>();
  return function run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(fn);
    const tail = result.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

export type KeyedMutex = ReturnType<typeof createKeyedMutex>;
