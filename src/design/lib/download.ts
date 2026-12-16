import { invoke } from "@tauri-apps/api/core";
import { isAndroid, isTauri } from "./platform";

/** The Android app saves through the system's save dialog: its WebView has no downloads. */
export const savesThroughDialog = (): boolean => isTauri() && isAndroid;

/** A file goes to the Android app's plugin in pieces this large (base64 over the plugin bridge). */
const PIECE = 1 << 20;

/** One save at a time: each stages its file in the plugin's one staging slot. */
let saving: Promise<unknown> = Promise.resolve();

/**
 * Saves `blob` as `name`: a download in browsers and the desktop webviews (to the Downloads
 * folder); in the Android app the system's save dialog, where the user picks where it goes.
 * Resolves `false` when the user backed out of that dialog.
 */
export async function saveBlob(blob: Blob, name: string): Promise<boolean> {
  if (savesThroughDialog()) {
    const run = saving.then(() => saveThroughPlugin(blob, name, invoke));
    saving = run.catch(() => undefined);
    return run;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  // Revoking at once can cancel a download that has not started reading yet.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}

/** A command of the Android app's plugin (Tauri's `invoke`). */
type PluginCall = <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;

/**
 * Saves `blob` through the Android app's plugin (`call`): `stage_file` a piece at a time, the
 * first starting the file over, then `save_file`, whose dialog lets the user pick where it goes.
 */
export async function saveThroughPlugin(blob: Blob, name: string, call: PluginCall): Promise<boolean> {
  for (let at = 0; at === 0 || at < blob.size; at += PIECE) {
    const bytes = new Uint8Array(await blob.slice(at, at + PIECE).arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    await call("plugin:teleflock-android|stage_file", { name, data: btoa(bin), first: at === 0 });
  }
  const { saved } = await call<{ saved: boolean }>("plugin:teleflock-android|save_file", { name, mime: blob.type.split(";")[0] || "application/octet-stream" });
  return saved;
}
