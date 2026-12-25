/** Settings sync: this device's settings saved on one of the user's hosts and shared with their other devices of the same kind (docs/architecture.md §6.44). */
export { startSettingsSync, useSettingsSync } from "./store";
export type { SettingsSyncView } from "./store";
export type { SyncKind } from "./engine";
export { SettingsSyncRows } from "./SettingsSyncRows";
export { isSynced } from "./registry";
