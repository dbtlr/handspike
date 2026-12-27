/** One refresh, plan or pass over owed work at a time. An apply or a run waits its turn. */
export function workSlot() {
  let active = false;
  const waiting: (() => Promise<void>)[] = [];
  async function drain() {
    while (waiting.length) {
      // Take the next in line before a refresh or a plan can see a free slot.
      // eslint-disable-next-line no-await-in-loop
      await waiting.shift()!().catch(() => {});
    }
    active = false;
  }
  /** Run `work` as soon as the slot is free, in the order given. */
  function wait(work: () => Promise<void>) {
    waiting.push(work);
    if (!active) {
      active = true;
      void drain();
    }
  }
  return {
    get busy() {
      return active;
    },
    /** Run `work` now. The caller checks `busy` first, in the same turn. */
    async take<T>(work: () => Promise<T>) {
      active = true;
      try {
        return await work();
      } finally {
        void drain();
      }
    },
    /** Wait for the turn of `work` and for its result. */
    async turn<T>(work: () => Promise<T>) {
      const result = Promise.withResolvers<T>();
      wait(async () => {
        try {
          result.resolve(await work());
        } catch (error) {
          result.reject(error);
        }
      });
      return result.promise;
    },
    wait,
  };
}
export type WorkSlot = ReturnType<typeof workSlot>;
