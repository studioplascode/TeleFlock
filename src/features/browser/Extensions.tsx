/**
 * The panel's extensions (docs/architecture.md §6.13): the Extensions (puzzle) menu, the pinned
 * extensions beside it, an extension's popup over the page, and the Add dialog.
 */
import { Check, Download, MoreHorizontal, Pin, PinOff, Plus, Puzzle, RotateCw, Settings2, Store, Trash2, TriangleAlert } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useBrowser } from "@/core";
import type { BrowserExtension, BrowserExtensionOffer } from "@/core/gen";
import { Button, cn, Dialog, DialogContent, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Input, Popover, PopoverContent, PopoverTrigger, Spinner } from "@/design";
import { openSetting } from "@/features/settings/links";
import { chooseOwnBrowser, startBrowser, stopBrowser } from "./actions";
import { browserController, useBrowserUi } from "./controller";
import { extensionNote, pinnedButtons, storeExtensionId } from "./extensionModel";
import {
  MAX_PINNED,
  MAX_PINNED_COMPACT,
  addOffered,
  closeAddDialog,
  inspectExtension,
  keepExtension,
  openAddDialog,
  openExtension,
  refreshExtensions,
  removeExtension,
  setAddSource,
  useAddExtension,
  useExtensions,
  usePinnedExtensions,
} from "./extensionState";
import type { ChromeAction } from "./input";
import { Viewport } from "./Viewport";

/** The Chrome Web Store's extensions, where "Get extensions" opens. */
const STORE_HOME = "https://chromewebstore.google.com/category/extensions";

function ExtensionIcon({ ext, className }: { ext: { icon?: string }; className?: string }) {
  return ext.icon ? <img src={ext.icon} alt="" draggable={false} className={cn("size-4 shrink-0 object-contain", className)} /> : <Puzzle className={cn("size-4 shrink-0 text-mute", className)} />;
}

/** The extensions pinned to the toolbar: one click opens one's popup for the shown tab (a second closes it). */
export function PinnedExtensions({ drives, compact }: { drives: boolean; compact: boolean }) {
  const list = useExtensions((s) => s.list);
  const pinned = usePinnedExtensions((s) => s.pinned);
  const open = useBrowserUi((s) => s.popup?.extensionId ?? null);
  if (!list?.supported) return null;
  return pinnedButtons(list.items, pinned, compact ? MAX_PINNED_COMPACT : MAX_PINNED).map((e) => (
    <IconButton
      key={e.id}
      label={!e.enabled ? `${e.name}: ${extensionNote(e) ?? "turned off"}` : drives ? e.name : `${e.name}: show one of your own tabs to use it`}
      size="sm"
      variant={open === e.id ? "secondary" : "ghost"}
      aria-pressed={open === e.id}
      disabled={!drives || !e.enabled}
      onClick={() => void openExtension(e)}
    >
      <ExtensionIcon ext={e} />
    </IconButton>
  ));
}

/** The Extensions button and its menu: every extension (open it, pin it, remove it, its update), Add extension, the Chrome Web Store. */
export function ExtensionsMenu({ drives }: { drives: boolean }) {
  const rev = useBrowser()?.extensionsRev;
  const list = useExtensions((s) => s.list);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    void refreshExtensions();
  }, [rev]);
  const attention = list?.items.some((e) => e.held || e.error) ?? false;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton label="Extensions" size="sm" variant={open ? "secondary" : "ghost"} badge={attention ? "!" : undefined}>
          <Puzzle />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-[352px] flex-col p-0">
        <ExtensionsList drives={drives} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

function ExtensionsList({ drives, close }: { drives: boolean; close(): void }) {
  const list = useExtensions((s) => s.list);
  const shownUrl = useBrowserUi((s) => (s.tabs.active ? (s.tabs.byId[s.tabs.active]?.url ?? "") : ""));
  const storeId = storeExtensionId(shownUrl);
  const add = () => {
    close();
    openAddDialog(storeId ?? "");
  };
  let body: ReactNode;
  if (!list) body = <p className="flex items-center gap-2 px-3 py-4 text-sm text-mute"><Spinner size={14} /> Reading the extensions…</p>;
  else if (!list.supported) body = <Unsupported message={list.message ?? "This browser can't load extensions for TeleFlock."} />;
  else if (list.items.length === 0) body = <p className="px-3 py-4 text-sm leading-relaxed text-mute">No extensions yet. Add one from the Chrome Web Store: paste its link, or open the store and click Add to Chrome.</p>;
  else {
    body = (
      <div className="flex max-h-[min(60vh,440px)] flex-col overflow-y-auto py-1">
        {list.items.map((e) => (
          <ExtensionRow key={e.id} ext={e} drives={drives} close={close} />
        ))}
      </div>
    );
  }
  return (
    <>
      <div className="flex items-baseline justify-between gap-2 border-b border-line px-3 pt-3 pb-2">
        <p className="text-sm font-bold text-ink">Extensions</p>
        {list?.supported && list.items.length > 0 && <p className="text-2xs text-mute-2">Pin up to {MAX_PINNED} to the toolbar</p>}
      </div>
      {body}
      <div className="flex flex-wrap items-center gap-2 border-t border-line p-2">
        <Button size="sm" variant="secondary" icon={<Plus />} disabled={!list?.supported} onClick={add}>
          {storeId ? "Add this extension" : "Add extension"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon={<Store />}
          onClick={() => {
            close();
            void browserController().newTab(STORE_HOME);
          }}
        >
          Chrome Web Store
        </Button>
      </div>
    </>
  );
}

function ExtensionRow({ ext: e, drives, close }: { ext: BrowserExtension; drives: boolean; close(): void }) {
  const pinned = usePinnedExtensions((s) => s.pinned);
  const isPinned = pinned.includes(e.id);
  const full = !isPinned && pinned.length >= MAX_PINNED;
  const note = extensionNote(e);
  const ours = e.source === "teleflock";
  const canOpen = drives && e.action && e.enabled;
  const [restarting, setRestarting] = useState(false);
  const restart = async () => {
    setRestarting(true);
    try {
      const headed = browserController().headed;
      if (await stopBrowser()) await startBrowser(headed);
    } finally {
      setRestarting(false);
    }
  };
  return (
    <div className="flex flex-col">
      <div className="flex items-start gap-1 px-2 py-1">
        <button
          type="button"
          disabled={!canOpen}
          title={!e.action ? `${e.name} has no toolbar button` : !drives ? "Show one of your own tabs to use it" : `Open ${e.name}`}
          onClick={() => {
            close();
            void openExtension(e);
          }}
          className="flex min-w-0 flex-1 items-start gap-2.5 rounded-sm px-1.5 py-1 text-left enabled:hover:bg-ink/6 disabled:cursor-default"
        >
          <ExtensionIcon ext={e} className="mt-0.5 size-5" />
          <span className="min-w-0 flex-1">
            <span className={cn("block truncate text-[13px] font-semibold", e.enabled ? "text-ink" : "text-mute")}>{e.name}</span>
            <span className="block truncate text-xs text-mute">
              {e.version}
              {ours ? "" : " · installed in the browser's own window"}
            </span>
            {note && !e.held && <span className={cn("mt-0.5 block text-xs leading-snug", e.error ? "text-error-ink" : "text-mute")}>{note}</span>}
          </span>
        </button>
        {e.action && (
          <IconButton label={isPinned ? "Unpin from the toolbar" : full ? `${MAX_PINNED} are pinned: unpin one first` : "Pin to the toolbar"} size="sm" disabled={full} variant={isPinned ? "secondary" : "ghost"} onClick={() => (isPinned ? usePinnedExtensions.getState().unpin(e.id) : usePinnedExtensions.getState().pin(e.id))}>
            {isPinned ? <PinOff /> : <Pin />}
          </IconButton>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label={`More for ${e.name}`} size="sm">
              <MoreHorizontal />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>{e.name}</DropdownMenuLabel>
            {e.checked != null && <DropdownMenuLabel className="font-normal text-mute">Checked for updates {new Date(e.checked).toLocaleString()}</DropdownMenuLabel>}
            <DropdownMenuItem
              icon={<Store />}
              onSelect={() => {
                close();
                void browserController().newTab(`https://chromewebstore.google.com/detail/${e.id}`);
              }}
            >
              Open in the Chrome Web Store
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {ours ? (
              <DropdownMenuItem icon={<Trash2 />} danger onSelect={() => void removeExtension(e)}>
                Remove from TeleFlock
              </DropdownMenuItem>
            ) : (
              <DropdownMenuLabel className="max-w-64 font-normal whitespace-normal text-mute">Installed in the browser's own window: remove it there (Open in its own window, then chrome://extensions).</DropdownMenuLabel>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {e.update && !e.held && (
        <div className="mx-3 mb-1.5 flex items-center gap-2 text-xs text-mute">
          <span className="min-w-0 flex-1">The update loads when the browser restarts.</span>
          <Button size="sm" variant="ghost" icon={<RotateCw />} loading={restarting} onClick={() => void restart()}>
            Restart now
          </Button>
        </div>
      )}
      {e.held && (
        <div className="mx-3 mb-2 rounded-md bg-sun-1/10 p-2.5 text-xs shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-sun-1)_30%,transparent)]">
          <p className="font-semibold text-ink">
            {e.name} {e.held.version} wants new permissions:
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-ink-2">
            {e.held.added.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
          <p className="mt-1.5 text-mute">Until you decide, {e.version} keeps running.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                close();
                openAddDialog(e.id, "review");
              }}
            >
              Review and update
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void keepExtension(e)}>
              Keep {e.version}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The browser that runs can't load extensions: what the core says, and what to do. */
function Unsupported({ message }: { message: string }) {
  const engine = useBrowser()?.engine;
  return (
    <div className="flex flex-col gap-3 px-3 py-3 text-sm">
      <p className="flex gap-2 leading-relaxed text-ink-2">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-sun-ink" />
        <span>{message}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        {!engine?.builtin && (
          <Button
            size="sm"
            variant="primary"
            icon={<Download />}
            onClick={() => {
              void chooseOwnBrowser();
              openSetting("browserDownload");
            }}
          >
            Use TeleFlock's browser
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => openSetting("browserEngine")}>
          Browser settings
        </Button>
      </div>
    </div>
  );
}

/**
 * An extension's popup over the page, where Chrome shows it under its toolbar button: its own
 * page, cast and driven like a tab (pointer, keys, IME, paste), acting on the shown tab. Esc, a
 * click outside it, or another tab shown closes it; the extension may close it too.
 */
export function ExtensionPopupOverlay({ onChrome }: { onChrome(action: ChromeAction): void }) {
  const ctl = browserController();
  const popup = useBrowserUi((s) => s.popup);
  const areaRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState<{ width: number; height: number } | null>(null);
  const at = popup?.at;
  useEffect(() => {
    const el = areaRef.current;
    if (!el || at == null) return;
    const ro = new ResizeObserver(() => setArea({ width: el.clientWidth, height: el.clientHeight }));
    ro.observe(el);
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && boxRef.current?.contains(e.target)) return;
      ctl.closePopup();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) ctl.closePopup();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      ro.disconnect();
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [at, ctl]);
  if (!popup) return null;
  // The browser sizes a popup to its content (at most 800 × 600); a smaller panel shows it scaled down.
  const size = popup.size ?? { width: 320, height: 120 };
  const avail = area ?? { width: size.width + 16, height: size.height + 12 };
  const k = Math.min(1, Math.max(0.2, (avail.width - 16) / size.width), Math.max(0.2, (avail.height - 12) / size.height));
  return (
    <div ref={areaRef} className="pointer-events-none absolute inset-0 z-raised overflow-hidden">
      <div
        ref={boxRef}
        role="dialog"
        aria-label={popup.name}
        className="pointer-events-auto absolute top-1.5 right-2 flex overflow-hidden rounded-lg bg-white shadow-[var(--shadow-d3),0_0_0_1px_var(--color-line-2)]"
        style={{ width: Math.round(size.width * k), height: Math.round(size.height * k) }}
      >
        {popup.targetId ? (
          <Viewport tabId={popup.targetId} drives onChrome={onChrome} onEscape={() => ctl.closePopup()} autoFocus loading={`Opening ${popup.name}…`} className="size-full flex-none bg-white" />
        ) : (
          <div className="flex size-full items-center justify-center gap-2 text-sm text-mute">
            <Spinner size={16} /> Opening {popup.name}…
          </div>
        )}
      </div>
    </div>
  );
}

/** What the extension may do, in the words of Chrome's install prompt; what a new version wants beyond what was approved stands out. */
function Offer({ offer, again, review }: { offer: BrowserExtensionOffer; again?: boolean; review: boolean }) {
  const added = offer.added ?? [];
  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="flex items-start gap-3">
        <ExtensionIcon ext={offer} className="size-10 rounded-md" />
        <div className="min-w-0 flex-1">
          <p className="font-bold text-ink">{offer.name}</p>
          <p className="text-xs text-mute">Version {offer.version} · from the Chrome Web Store, its signature checked</p>
        </div>
      </div>
      {offer.description && <p className="leading-relaxed text-ink-2">{offer.description}</p>}
      {again && <p className="rounded-md bg-ink/5 p-2.5 text-xs text-mute">The earlier check had expired, so TeleFlock checked it again: this is what it is now. Review it before adding it.</p>}
      {added.length > 0 && (
        <div className="rounded-md bg-sun-1/10 p-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-sun-1)_30%,transparent)]">
          <p className="text-xs font-bold text-ink">New in {offer.version}: it wants to</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-ink-2">
            {added.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <p className="text-xs font-bold text-ink">{offer.permissions.length > 0 ? "It can:" : "It asks for no access Chrome warns about."}</p>
        {offer.permissions.length > 0 && (
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-ink-2">
            {offer.permissions.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
      </div>
      {offer.installed === "teleflock" && !review && <p className="text-xs text-mute">It's in TeleFlock already: adding it again updates it to {offer.version}.</p>}
      {offer.installed === "browser" && <p className="text-xs text-error-ink">It's installed in the browser's own window already: use it from there, or remove it there first.</p>}
    </div>
  );
}

/**
 * Add extension: a Chrome Web Store link or id → the extension, checked, with what it may do →
 * added (exactly that package) and pinned while there is room. The store's own "Add to Chrome"
 * and a held update's Review open it on the extension.
 */
export function AddExtensionDialog() {
  const { open, from, source, state } = useAddExtension();
  const list = useExtensions((s) => s.list);
  const tabId = useBrowserUi((s) => s.tabs.active);
  const review = from === "review";
  const unsupported = list && !list.supported ? (list.message ?? "This browser can't load extensions for TeleFlock.") : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (source.trim()) void inspectExtension(source.trim());
  };
  let title = review ? "Update the extension" : "Add an extension";
  let body: ReactNode = null;
  let footer: ReactNode = (
    <Button variant="ghost" onClick={closeAddDialog}>
      Cancel
    </Button>
  );
  if (unsupported) {
    body = <Unsupported message={unsupported} />;
  } else if (state.step === "source") {
    body = (
      <form id="tf-add-extension" onSubmit={submit} className="flex flex-col gap-2">
        <label htmlFor="tf-add-extension-source" className="text-2xs font-bold tracking-[0.02em] text-mute">
          Chrome Web Store link or extension ID
        </label>
        <Input id="tf-add-extension-source" autoFocus value={source} invalid={!!state.error} placeholder="chromewebstore.google.com/detail/…" spellCheck={false} autoComplete="off" onChange={(e) => setAddSource(e.target.value)} />
        {state.error ? <p className="text-xs font-semibold text-error-ink">{state.error}</p> : <p className="text-xs text-mute-2">Open the extension's page in the Chrome Web Store and copy its address, or paste its 32-letter ID. TeleFlock downloads it from the store and checks its signature before showing you what it may do.</p>}
      </form>
    );
    footer = (
      <>
        <Button variant="ghost" onClick={closeAddDialog}>
          Cancel
        </Button>
        <Button variant="primary" type="submit" form="tf-add-extension" disabled={!source.trim()}>
          Continue
        </Button>
      </>
    );
  } else if (state.step === "checking") {
    body = (
      <p className="flex items-center gap-3 py-3 text-sm text-mute">
        <Spinner size={18} />
        {state.again ? "That check had expired: TeleFlock checks the extension again…" : "Downloading it from the Chrome Web Store and checking its signature…"}
      </p>
    );
  } else if (state.step === "offer" || state.step === "adding") {
    const offer = state.offer;
    const update = offer.installed === "teleflock";
    title = update ? `Update “${offer.name}”?` : `Add “${offer.name}”?`;
    body = <Offer offer={offer} again={state.step === "offer" ? state.again : undefined} review={review} />;
    footer = (
      <>
        <Button variant="ghost" onClick={closeAddDialog} disabled={state.step === "adding"}>
          Cancel
        </Button>
        <Button variant="primary" loading={state.step === "adding"} disabled={offer.installed === "browser"} onClick={() => void addOffered(offer)}>
          {update ? `Update to ${offer.version}` : "Add extension"}
        </Button>
      </>
    );
  } else if (state.step === "added") {
    const { offer, item, pinned } = state;
    title = item?.error ? `${offer.name} didn't load` : `${offer.name} is added`;
    body = (
      <div className="flex flex-col gap-2 text-sm">
        {item?.error ? (
          <p className="flex gap-2 text-error-ink">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" />
            {item.error}
          </p>
        ) : (
          <p className="flex items-center gap-2 text-ink-2">
            <Check className="size-4 shrink-0 text-done" />
            Version {offer.version} is in your browser{pinned ? " and pinned to the toolbar: click its icon to open it" : ": find it in the Extensions menu (the puzzle icon)"}.
          </p>
        )}
        <p className="text-xs text-mute">TeleFlock loads it at every start and checks the Chrome Web Store for updates once a day; an update that wants more access waits for you.</p>
      </div>
    );
    footer = (
      <>
        {item?.action && item.enabled && !item.error && tabId && (
          <Button
            variant="secondary"
            onClick={() => {
              closeAddDialog();
              void openExtension(item);
            }}
          >
            Open it
          </Button>
        )}
        <Button variant="primary" onClick={closeAddDialog}>
          Done
        </Button>
      </>
    );
  } else {
    title = "Couldn't add the extension";
    body = (
      <p className="flex gap-2 text-sm text-error-ink">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" />
        {state.error}
      </p>
    );
    footer = (
      <>
        <Button variant="ghost" onClick={closeAddDialog}>
          Cancel
        </Button>
        <Button variant="primary" icon={<RotateCw />} onClick={() => (source.trim() ? void inspectExtension(source.trim()) : useAddExtension.setState({ state: { step: "source" } }))}>
          Try again
        </Button>
      </>
    );
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) closeAddDialog();
      }}
    >
      <DialogContent title={title} description={from === "store" && state.step !== "added" ? "From the Chrome Web Store's Add to Chrome" : undefined} icon={<Puzzle />} width={500} footer={footer}>
        {body}
      </DialogContent>
    </Dialog>
  );
}
