/**
 * The demo's TeleFlock Browser tabs (`?demo`): the demo backend (`./browser`) reports who owns them
 * (`BrowserStatus.tabs`), the panel's fake browser (`src/features/browser/demo`) shows them. Tabs an
 * agent opens later (an allowed request) go through `openDemoAgentTab`, so the fake opens them too,
 * whether it is running yet or not. Extensions too: the backend lists and adds the ones of the
 * demo's Chrome Web Store (`DEMO_EXTENSIONS`), the fake shows their store pages and opens their
 * popups when a button is clicked (`triggerDemoExtensionAction`).
 */
export interface DemoBrowserTab {
  /** CDP target id. */
  targetId: string;
  url: string;
  /** Window the tab opens in: the user's tabs share window 1; an agent's first tab gets a window of its own while the browser runs headless and opens in window 1 while it has its own window (as the core places them). */
  window: number;
  /** The agent the tab belongs to; absent: the user's. */
  owner?: { hostId: string; agentId: string };
}

export const DEMO_BROWSER_TABS: readonly DemoBrowserTab[] = [
  { targetId: "demo-tab-start", url: "https://start.teleflock.demo/", window: 1 },
  { targetId: "demo-tab-mail", url: "https://mail.example.com/inbox", window: 1 },
  { targetId: "demo-tab-quota", url: "https://dashboard.example.com/billing", window: 2, owner: { hostId: "forge", agentId: "quota" } },
  { targetId: "demo-tab-ci", url: "https://ci.example.com/runs", window: 3, owner: { hostId: "forge", agentId: "ci" } },
];

/** The fake browser's WebSocket address: the panel connects to the in-process fake instead of a socket. */
export const DEMO_BROWSER_WS = "demo:browser";

/** Where the address bar searches on `?demo`: the fake's own search page (a real search engine is a network error there). */
export const DEMO_SEARCH_URL = "https://search.teleflock.demo/?q=";

/** An extension of the demo's Chrome Web Store: what the store page shows, what adding it offers, its icon and its popup. */
export interface DemoExtension {
  /** As the Chrome Web Store gives it: 32 letters a–p. */
  id: string;
  name: string;
  /** Its store page: `https://chromewebstore.google.com/detail/<slug>/<id>`. */
  slug: string;
  /** The version the store offers now. */
  version: string;
  /** One line for the store's list, and the store page's description. */
  summary: string;
  description: string;
  publisher: string;
  rating: number;
  users: number;
  /** What the store's version may do, in the words of Chrome's install prompt. */
  permissions: readonly string[];
  /** Its icon: the letter on a rounded square in the colour. */
  color: string;
  letter: string;
  /** The page its toolbar button opens and that page's size (CSS px); absent: the button only clicks. */
  popup?: { page: string; width: number; height: number };
}

/** A password manager: its popup fills the mail sign-in form (TeleFlock's, with a held update that wants the browsing history). */
export const DEMO_PASS: DemoExtension = {
  id: "ohgdmacpkfejbnlioakhgmpdcbfenjli",
  name: "Example Pass",
  slug: "example-pass",
  version: "3.3.0",
  summary: "Your logins, filled in one click",
  description: "Example Pass keeps your logins end-to-end encrypted and fills them into the sign-in forms of the sites you saved them for, in one click from the toolbar.",
  publisher: "example.com",
  rating: 4.8,
  users: 120_000,
  permissions: ["Read and change all your data on all websites", "Read your browsing history", "Display notifications"],
  color: "#6d4aff",
  letter: "P",
  popup: { page: "popup.html", width: 360, height: 420 },
};

/** A button without a popup (installed in the browser's own window). */
export const DEMO_NIGHT_MODE: DemoExtension = {
  id: "bnhkdjmfgpeoaclihnkpfadmcgjbleoe",
  name: "Night Mode",
  slug: "night-mode",
  version: "4.9.2",
  summary: "A dark theme for every website",
  description: "Night Mode turns any website dark with a click on its toolbar button and remembers your choice for each site.",
  publisher: "nightmode.example",
  rating: 4.6,
  users: 2_400_000,
  permissions: ["Read and change all your data on all websites"],
  color: "#1e293b",
  letter: "N",
};

/** Only in the store: one to add. */
export const DEMO_TRANSLATE: DemoExtension = {
  id: "kdpjmhgbneclafoikplbdjgfmhcneaoi",
  name: "Example Translate",
  slug: "example-translate",
  version: "2.0.4",
  summary: "Translate what you read",
  description: "Example Translate translates the text you select on Example Docs and Example Mail into your language, right where you read it.",
  publisher: "example.com",
  rating: 4.5,
  users: 85_000,
  permissions: ["Read and change your data on docs.example.com and mail.example.com"],
  color: "#0d9488",
  letter: "T",
  popup: { page: "popup.html", width: 320, height: 240 },
};

/** The demo's Chrome Web Store. */
export const DEMO_EXTENSIONS: readonly DemoExtension[] = [DEMO_PASS, DEMO_NIGHT_MODE, DEMO_TRANSLATE];

export function demoExtension(id: string): DemoExtension | undefined {
  return DEMO_EXTENSIONS.find((e) => e.id === id);
}

/** An extension's toolbar button clicked for a tab (`browser.extensionAction`), as `Extensions.triggerAction` does it. */
export interface DemoExtensionAction {
  extensionId: string;
  /** The tab's page (CDP target id). */
  targetId: string;
}

let opened: DemoBrowserTab[] = [];
let listener: ((tab: DemoBrowserTab) => void) | null = null;
let actionListener: ((action: DemoExtensionAction) => boolean) | null = null;

/** The demo backend: an agent opened a tab. The fake browser opens it now, or when it starts. */
export function openDemoAgentTab(tab: DemoBrowserTab): void {
  opened = [...opened, tab];
  listener?.(tab);
}

/** The fake browser: the tabs agents opened so far; `onOpen` hears of later ones (one listener, the newest). */
export function demoAgentTabs(onOpen: (tab: DemoBrowserTab) => void): readonly DemoBrowserTab[] {
  listener = onOpen;
  return opened;
}

/** The demo backend: an extension's button was clicked for a tab; the fake browser opens its popup over the tab (one with a popup). False: the fake has no such tab, or doesn't run. */
export function triggerDemoExtensionAction(action: DemoExtensionAction): boolean {
  return actionListener?.(action) ?? false;
}

/** The fake browser: hears extensions' button clicks (one listener, the newest) and says whether it has the tab. */
export function onDemoExtensionAction(listen: (action: DemoExtensionAction) => boolean): void {
  actionListener = listen;
}

/** Tests: forgets the tabs agents opened and the listeners. */
export function resetDemoAgentTabs(): void {
  opened = [];
  listener = null;
  actionListener = null;
}
