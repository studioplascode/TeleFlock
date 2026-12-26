/**
 * tf-devserver's token on the page's side (architecture §5.3). The server puts it in the address it prints at its start
 * and in no answer, so the page has it from its own address. There it would end up in the history, bookmarks and
 * screenshots: it moves to this tab's sessionStorage, where a reload finds it. Saved per socket: a token never goes to
 * another one, whatever `?core=` says.
 */

const KEY = "tf.devserverToken:";

/** The token this tab opened the socket `ws` with before. */
export function savedToken(ws: string): string | undefined {
  try {
    return sessionStorage.getItem(KEY + ws) || undefined;
  } catch {
    return undefined;
  }
}

/** Saves `token` for the socket `ws` and takes it out of the page's address. Without a storage it stays there: a reload needs it. */
export function keepToken(ws: string, token: string): void {
  try {
    sessionStorage.setItem(KEY + ws, token);
  } catch {
    return;
  }
  const url = new URL(location.href);
  if (!url.searchParams.has("token")) return;
  url.searchParams.delete("token");
  history.replaceState(history.state, "", url);
}

/** Whether tf-devserver answers at `ws` and refuses `token`, or that there is none (401): a failed socket doesn't say why. */
export async function tokenRefused(ws: string, token?: string): Promise<boolean> {
  const url = new URL(ws);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  if (token) url.searchParams.set("token", token);
  try {
    return (await fetch(url, { cache: "no-store" })).status === 401;
  } catch {
    return false;
  }
}
