import { describe, expect, test } from "bun:test";
import { isOffered, SETTING_IDS, type SettingId, SETTINGS, type SettingsDevice, worded } from "./catalog";
import { searchSettings } from "./search";

const COMPUTER: SettingsDevice = { phone: false, app: true, windows: true, notifications: true, keepPosted: false, tailnet: false, battery: true, speechModels: true };
const PHONE: SettingsDevice = { phone: true, app: true, windows: false, notifications: true, keepPosted: true, tailnet: true, battery: true, speechModels: true };

const first = (query: string, d = COMPUTER) => searchSettings(query, d)[0];

describe("the search of Settings", () => {
  test("every setting a device has is found by its label: once, and before every other setting", () => {
    for (const d of [COMPUTER, PHONE]) {
      for (const id of SETTING_IDS.filter((s) => isOffered(s, d))) {
        const label = worded(SETTINGS[id].label, d.phone);
        const found = searchSettings(label, d).filter((h) => h.setting);
        expect(found[0]?.setting).toBe(id);
        expect(found.filter((h) => h.label === label)).toHaveLength(1);
      }
    }
  });

  test("what people call a setting leads to it", () => {
    const asked: [string, SettingId][] = [
      ["dark mode", "theme"],
      ["light", "theme"],
      ["reduce motion", "animation"],
      ["font size", "terminalText"],
      ["sound", "notifySound"],
      ["do not disturb", "quietHours"],
      ["voice", "speechRecognition"],
      ["dictionary", "yourWords"],
      ["default model", "defaultModel"],
      ["commit message", "aiNaming"],
      ["cookies", "browserClear"],
      ["global shortcut", "quickCapture"],
      ["changelog", "whatsNew"],
      ["push", "pushServices"],
      ["webhook", "pushServices"],
      ["auto answer", "decideForMe"],
      ["rate limit", "limitResume"],
      ["pr comments", "prFeedback"],
      ["requested review", "reviewRequests"],
      ["disk full", "worktrees"],
      ["mcp", "ompMcp"],
      ["api key", "ompAccounts"],
    ];
    expect(asked.map(([query]) => [query, first(query)?.setting])).toEqual(asked);
  });

  test("a whole question, a slip and half a word are enough", () => {
    expect(first("How do I turn off the sound?")?.setting).toBe("notifySound");
    expect(first("quite hours")?.setting).toBe("quietHours");
    expect(first("templ")?.setting).toBe("templates");
    expect(first("notifcations")).toMatchObject({ page: "notifications", label: "Notifications" });
  });

  test("a device finds only the settings it has", () => {
    expect(searchSettings("quick capture", PHONE)).toEqual([]);
    expect(searchSettings("keep me posted", COMPUTER)).toEqual([]);
    expect(first("keep me posted", PHONE)?.setting).toBe("keepPosted");
    // Tailscale in TeleFlock is a phone's; on a computer the hosts have it.
    expect(first("tailscale", PHONE)?.setting).toBe("tailscale");
    expect(first("tailscale")?.setting).toBe("hosts");
  });

  test("nothing for what no setting is about", () => {
    expect(searchSettings("zebra", COMPUTER)).toEqual([]);
    expect(searchSettings("  ", COMPUTER)).toEqual([]);
  });
});
