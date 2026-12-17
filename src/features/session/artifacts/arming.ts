import { useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * A step a page can open (architecture §3.32: the form sheet, the link prompt) takes a press on its
 * button only this long after its dialog stopped moving, and after the last press inside it: a
 * press the user meant for the page (a double click, a tap in rhythm) can't land on it.
 */
export const ARM_MS = 1000;
/** The longest an open animation is waited for. */
const SETTLE_MAX_MS = 2000;

/**
 * Arming for such a step: it arms {@link ARM_MS} after its dialog's open animation settled, and
 * every press inside the dialog before that (a pointer going down, a key that isn't a held key's
 * repeat) starts the wait again, so a page that has the user click or tap in a rhythm can't land a
 * press on its button however long the rhythm goes on. `key` starts it over (another submission,
 * another link); `ready` is what else it waits for (every long value shown). `root` goes on an
 * element inside the dialog; `armedAt` is when it armed (`performance.now()`; a press that began
 * before doesn't count), undefined while it isn't.
 */
export function useArming(open: boolean, key: unknown, ready = true) {
  const root = useRef<HTMLDivElement>(null);
  // The key the wait last ran out for: a wait for an earlier submission or link doesn't arm this one.
  const [waited, setWaited] = useState<{ key: unknown } | null>(null);
  const armed = open && waited?.key === key && ready;
  const armedAt = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    armedAt.current = armed ? performance.now() : undefined;
  }, [armed]);
  useEffect(() => {
    setWaited(null);
    if (!open) return;
    const started = performance.now();
    let last = "";
    let still = 0;
    let frame = 0;
    let timer: number | undefined;
    let settled = false;
    const wait = () => {
      clearTimeout(timer);
      setWaited(null);
      timer = window.setTimeout(() => setWaited({ key }), ARM_MS);
    };
    const dialog = () => root.current?.closest('[role="dialog"]') ?? root.current;
    // Settled once the dialog's box stayed put for three frames (its open animation, whatever it is).
    const tick = () => {
      const box = dialog()?.getBoundingClientRect();
      const at = box ? `${box.x} ${box.y} ${box.width} ${box.height}` : "";
      still = at && at === last ? still + 1 : 0;
      last = at;
      if (still >= 3 || performance.now() - started > SETTLE_MAX_MS) {
        settled = true;
        wait();
      } else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    // Heard on the document: the dialog mounts in a portal after this runs.
    const press = (e: Event) => {
      if (!settled || armedAt.current !== undefined || (e instanceof KeyboardEvent && e.repeat)) return;
      if (e.target instanceof Node && dialog()?.contains(e.target)) wait();
    };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("keydown", press, true);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("keydown", press, true);
    };
  }, [open, key]);
  return { root, armed, armedAt };
}
