/** One refresh, plan, apply or run at a time. A schedule waits its turn. A request is refused. */
export function workSlot() {
  let active = false;
  const waiting: (() => Promise<void>)[] = [];
  async function drain() {
    while (waiting.length) {
      // Take the next schedule before any request can see a free slot.
      // eslint-disable-next-line no-await-in-loop
      await waiting.shift()!().catch(() => {});
    }
    active = false;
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
    /** Run `work` as soon as the slot is free, in the order given. */
    wait(work: () => Promise<void>) {
      waiting.push(work);
      if (!active) {
        active = true;
        void drain();
      }
    },
  };
}
export type WorkSlot = ReturnType<typeof workSlot>;
