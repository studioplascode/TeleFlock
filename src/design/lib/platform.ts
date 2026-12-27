import { isTauri as tauriIsTauri } from "@tauri-apps/api/core";
import { PHONE_LAYOUT } from "../tokens";

/** True inside a Tauri webview (desktop or Android); false in a plain browser (e.g. `bun run dev`). */
export const isTauri: () => boolean = tauriIsTauri;

const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;

export const isAndroid = /Android/i.test(ua);
const isIOS = /iPhone|iPad|iPod/i.test(ua);
export const isWindows = /Windows/i.test(ua);
/** macOS: the Tauri window keeps native traffic lights over the title bar (tauri.macos.conf.json). */
export const isMac = !isAndroid && /Macintosh|Mac OS X/i.test(ua);

/** Desktop Linux: the only platform whose window is created able to show what is behind it (tauri.linux.conf.json). */
export const isLinux = !isAndroid && /Linux/i.test(ua);

/** The app has the phone layout now, for code that runs once; components follow it with `useIsMobile`. */
export function phoneLayout(): boolean {
  return typeof matchMedia === "function" && matchMedia(PHONE_LAYOUT).matches;
}

/** On a phone: the Android app, a phone's browser, or a window with the phone layout. For what may interrupt; for layout, `useIsMobile`. */
export function onPhone(): boolean {
  return isAndroid || isIOS || phoneLayout();
}

/** Desktop Tauri window with custom chrome (TitleBar renders window controls). */
export function hasCustomWindowChrome(): boolean {
  return isTauri() && !isAndroid && !isMac;
}
