import { PAGES, SETTINGS, type SettingsDevice } from "./catalog";
import { openFound } from "./links";
import { type Hit, searchSettings, settingsOf } from "./search";

const keyOf = (hit: Hit): string => hit.setting ?? hit.page;

/**
 * This device's settings as commands of the palette ("Settings: Quiet hours"), and the pages by their names. Settings
 * with a page of their own (hosts, omp's) are views there already. `setting` is what `foundSettings` answers with.
 */
export function settingCommands(device: SettingsDevice) {
  return settingsOf(device)
    .filter((hit) => !hit.setting || !SETTINGS[hit.setting].opens)
    .map((hit) => {
      const Icon = PAGES[hit.page].icon;
      return {
        id: `setting:${keyOf(hit)}`,
        group: "Settings",
        setting: keyOf(hit),
        title: `Settings: ${hit.label}`,
        hint: hit.about,
        keywords: [hit.label, ...(hit.setting ? SETTINGS[hit.setting].words.split(", ") : [])],
        icon: <Icon />,
        run: () => openFound(hit),
      };
    });
}

/** Which of them a query means: the search of Settings itself, by whole words and what people call them. */
export function foundSettings(query: string, device: SettingsDevice): ReadonlySet<string> {
  return new Set(searchSettings(query, device).map(keyOf));
}
