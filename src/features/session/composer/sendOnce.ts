/**
 * A box's send, one at a time: a send asked for while the last one is still on its way (a second Enter during the
 * round trip, before the draft is cleared) does nothing but call `busy`, so a prompt never goes twice. `running` lives
 * with the box (a ref), so every render's `send` shares it.
 */
export function sendOnce<A extends unknown[]>(running: { current: boolean }, send: (...args: A) => Promise<void>, busy: () => void): (...args: A) => Promise<void> {
  return async (...args) => {
    if (running.current) {
      busy();
      return;
    }
    running.current = true;
    try {
      await send(...args);
    } finally {
      running.current = false;
    }
  };
}
