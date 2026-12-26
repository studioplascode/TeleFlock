/** Settings sync: this device's settings saved on one of the user's hosts and shared with their other devices, all of them or those of its kind (docs/architecture.md §6.44). */
export { startSettingsSync, useSettingsSync } from "./store";
export { devices, SettingsSyncRows, SharedLine } from "./SettingsSyncRows";
export { type Reach, reachOf } from "./registry";
