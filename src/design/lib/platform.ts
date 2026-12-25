import { isTauri as tauriIsTauri } from "@tauri-apps/api/core";
import { MOBILE_MAX_WIDTH } from "../tokens";

/** True inside a Tauri webview (desktop or Android); false in a plain browser (e.g. `bun run dev`). */
export const isTauri: () => boolean = tauriIsTauri;

const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;

export const isAndroid = /Android/i.test(ua);
const isIOS = /iPhone|iPad|iPod/i.test(ua);
export const isWindows = /Windows/i.test(ua);
/** macOS: the Tauri window keeps native traffic lights over the title bar (tauri.macos.conf.json). */
export const isMac = !isAndroid && /Macintosh|Mac OS X/i.test(ua);

/** On a phone: the Android app, a phone's browser, or a window narrow enough for the phone layout. For what may interrupt; for layout, `useIsMobile`. */
export function onPhone(): boolean {
  return isAndroid || isIOS || (typeof matchMedia === "function" && matchMedia(`(max-width: ${MOBILE_MAX_WIDTH}px)`).matches);
}

/** Desktop Tauri window with custom chrome (TitleBar renders window controls). */
export function hasCustomWindowChrome(): boolean {
  return isTauri() && !isAndroid && !isMac;
}
