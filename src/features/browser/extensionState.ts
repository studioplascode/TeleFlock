/**
 * Extensions in the browser panel (docs/architecture.md §6.13; the app core's `browser.extension*`,
 * §5.2): the list the app core keeps (`browser.extensions`, read again whenever
 * `BrowserStatus.extensionsRev` changes), the toolbar's pinned extensions (this device, at most
 * `MAX_PINNED`), opening one's popup for the shown tab, and the Add dialog: a Chrome Web Store link
 * or id → the core's offer (what it may do, in Chrome's install prompt's words, and the package's
 * hash) → added, bound to the package the user saw. An offer the core no longer holds is checked
 * again and shown again before anything installs.
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { core, getBrowserStatus, toApiError } from "@/core";
import { deviceStorage } from "@/core/deviceStorage";
import type { BrowserExtension, BrowserExtensionOffer, BrowserExtensions } from "@/core/gen";
import { toast } from "@/design";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { browserCall } from "./actions";
import { browserController } from "./controller";

/** Extensions pinned beside the Extensions button at most (as in Chrome's toolbar, a few). */
export const MAX_PINNED = 4;
/** …of which the split panel's narrow toolbar shows this many. */
export const MAX_PINNED_COMPACT = 2;

// ---------------------------------------------------------------- the list

interface ListState {
  list: BrowserExtensions | null;
  /** `BrowserStatus.extensionsRev` when the list was read. */
  rev: number | null;
}

export const useExtensions = create<ListState>(() => ({ list: null, rev: null }));

let reading: Promise<void> | null = null;

/** Reads the list again when the app core's has changed since (`force`: in any case). */
export function refreshExtensions(force = false): Promise<void> {
  const rev = getBrowserStatus()?.extensionsRev ?? null;
  const s = useExtensions.getState();
  if (!force && s.list && s.rev === rev) return Promise.resolve();
  reading ??= core
    .app("browser.extensions", {})
    .then((list) => useExtensions.setState({ list, rev }))
    .catch(() => useExtensions.setState({ list: null, rev }))
    .finally(() => {
      reading = null;
    });
  return reading;
}

function listed(list: BrowserExtensions | null): void {
  if (list) useExtensions.setState({ list, rev: getBrowserStatus()?.extensionsRev ?? null });
}

// ---------------------------------------------------------------- pins

interface PinState {
  pinned: string[];
  pin(id: string): void;
  unpin(id: string): void;
}

/** The extensions pinned to the toolbar on this device, in the order they were pinned. */
export const usePinnedExtensions = create<PinState>()(
  persist(
    (set) => ({
      pinned: [],
      pin: (id) => set((s) => (s.pinned.includes(id) || s.pinned.length >= MAX_PINNED ? s : { pinned: [...s.pinned, id] })),
      unpin: (id) => set((s) => ({ pinned: s.pinned.filter((x) => x !== id) })),
    }),
    { name: "tf.browser.pinnedExtensions", storage: createJSONStorage(() => deviceStorage), partialize: ({ pinned }) => ({ pinned }) },
  ),
);

// ---------------------------------------------------------------- the toolbar button

/**
 * An extension's toolbar button, clicked for the shown tab: its popup opens over the page (or, a
 * second click, the open one closes); an extension without a popup just gets the click.
 */
export async function openExtension(e: BrowserExtension): Promise<void> {
  const ctl = browserController();
  const tabId = ctl.state.tabs.active;
  if (!tabId) return;
  if (e.popup && !ctl.expectPopup({ id: e.id, name: e.name, page: e.popup }, tabId)) return;
  const done = await browserCall("browser.extensionAction", { id: e.id, targetId: tabId }, `Couldn't open ${e.name}`);
  if (done == null) ctl.popupFailed(e.id);
}

// ---------------------------------------------------------------- remove, keep

/** Removes one of TeleFlock's extensions, after a confirm (its data in the browser goes with it). */
export async function removeExtension(e: BrowserExtension): Promise<boolean> {
  const ok = await confirmAction({
    title: `Remove ${e.name}?`,
    body: "It leaves the TeleFlock Browser with everything it stored there (its settings, and a sign-in to it). You can add it again from the Chrome Web Store.",
    confirmLabel: "Remove",
    danger: true,
  });
  if (!ok) return false;
  const list = await browserCall("browser.extensionRemove", { id: e.id }, `Couldn't remove ${e.name}`);
  if (!list) return false;
  listed(list);
  usePinnedExtensions.getState().unpin(e.id);
  toast({ title: `${e.name} removed`, status: "done", duration: 2600 });
  return true;
}

/** A held update: the user keeps the version they approved. */
export async function keepExtension(e: BrowserExtension): Promise<void> {
  const list = await browserCall("browser.extensionKeep", { id: e.id }, `Couldn't keep ${e.name} ${e.version}`);
  listed(list);
}

// ---------------------------------------------------------------- the Add dialog

export type AddStep =
  /** Paste a store link or id. */
  | { step: "source"; error?: string }
  /** The core downloads and checks the package. */
  | { step: "checking"; again?: boolean }
  /** What it is and may do; Add (or Update) binds to this offer's package. `again`: the earlier check had expired, this is the package now. */
  | { step: "offer"; offer: BrowserExtensionOffer; again?: boolean }
  | { step: "adding"; offer: BrowserExtensionOffer }
  | { step: "added"; offer: BrowserExtensionOffer; item: BrowserExtension | null; pinned: boolean }
  | { step: "failed"; error: string };

interface AddState {
  open: boolean;
  /** What opened it: the menu, the store's own "Add to Chrome", or a held update's Review. */
  from: "menu" | "store" | "review";
  source: string;
  state: AddStep;
  /** Bumped by every new dialog: answers of an earlier one are dropped. */
  run: number;
}

export const useAddExtension = create<AddState>(() => ({ open: false, from: "menu", source: "", state: { step: "source" }, run: 0 }));

/** Opens the Add dialog; with a `source` (a store link or id) it checks that extension at once. */
export function openAddDialog(source = "", from: AddState["from"] = "menu"): void {
  const run = useAddExtension.getState().run + 1;
  useAddExtension.setState({ open: true, from, source, state: { step: "source" }, run });
  if (source) void inspectExtension(source);
}

export function closeAddDialog(): void {
  useAddExtension.setState((s) => ({ open: false, run: s.run + 1 }));
}

export function setAddSource(source: string): void {
  useAddExtension.setState({ source });
}

/** Asks the core to download and check the extension `source` names; shows its offer. */
export async function inspectExtension(source: string, again = false): Promise<void> {
  const { run } = useAddExtension.getState();
  useAddExtension.setState({ source, state: { step: "checking", again } });
  try {
    const offer = await core.app("browser.extensionInspect", { source });
    if (useAddExtension.getState().run === run) useAddExtension.setState({ state: { step: "offer", offer, again } });
  } catch (e) {
    const err = toApiError(e);
    if (useAddExtension.getState().run !== run) return;
    useAddExtension.setState({ state: err.code === "invalid_params" ? { step: "source", error: err.message } : { step: "failed", error: err.message } });
  }
}

/**
 * Adds the offered package (its id, version and hash: the one the user saw). An offer the core no
 * longer holds is checked again and shown again; nothing is added until the user confirms that.
 */
export async function addOffered(offer: BrowserExtensionOffer): Promise<void> {
  const { run, source } = useAddExtension.getState();
  useAddExtension.setState({ state: { step: "adding", offer } });
  try {
    const list = await core.app("browser.extensionAdd", { id: offer.id, version: offer.version, hash: offer.hash });
    listed(list);
    const item = list.items.find((e) => e.id === offer.id) ?? null;
    const pins = usePinnedExtensions.getState();
    const pinned = !!item?.action && (pins.pinned.includes(offer.id) || pins.pinned.length < MAX_PINNED);
    if (pinned) pins.pin(offer.id);
    if (useAddExtension.getState().run === run) useAddExtension.setState({ state: { step: "added", offer, item, pinned } });
  } catch (e) {
    const err = toApiError(e);
    if (useAddExtension.getState().run !== run) return;
    if (err.code === "stale") {
      await inspectExtension(source || offer.id, true);
      return;
    }
    useAddExtension.setState({ state: { step: "failed", error: err.message } });
  }
}
