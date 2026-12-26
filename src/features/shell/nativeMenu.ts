/** Where the web view's own menu has something to offer: paste and spelling, a link or picture to copy, a player, a terminal. */
const HELPS = "input, textarea, [contenteditable='true'], a[href], img, video, audio, .xterm";

/**
 * The web view answers a right-click nobody handled with the browser's menu (Back, Refresh, Save as, Print), which does
 * nothing sensible in an app. Keep it to the places it helps and to selected text; elsewhere no menu opens.
 */
export function guardNativeMenu(target: Window = window): () => void {
  const onContextMenu = (e: MouseEvent) => {
    const on = e.target instanceof Element ? e.target : null;
    const selected = target.getSelection()?.isCollapsed === false;
    if (!selected && !on?.closest(HELPS)) e.preventDefault();
  };
  target.addEventListener("contextmenu", onContextMenu);
  return () => target.removeEventListener("contextmenu", onContextMenu);
}
