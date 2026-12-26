import { BatteryMedium, Check, ClipboardPaste, Copy, Download, FileUp, Leaf, MoreHorizontal, Pencil, PlugZap, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  Button,
  type CustomTheme,
  cn,
  countsAsBattery,
  Dialog,
  DialogContent,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  effectivePreference,
  hasErrors,
  IconButton,
  inspectThemeCss,
  Kbd,
  nameFromFileName,
  type PowerSnapshot,
  PRESETS,
  presetById,
  SegmentedControl,
  Switch,
  THEME_ESCAPE_KEYS,
  type ThemeIssue,
  toast,
  useIsMobile,
  useMotionPreference,
  useNow,
  useThemeStore,
} from "@/design";
import { useSettings } from "@/core";
import { demoPower } from "@/core/demo/power";
import type { MotionPref, Settings } from "@/core/gen";
import { errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { MOTION_COPY, More, Row, SAVER_NAME, saveSettings, Section, SettingRow } from "./parts";
import { type EditorTarget, ThemeEditor } from "./ThemeEditor";
import { MiniSpecimen, ThemeScope } from "./ThemePreview";
import { canDownloadThemes, downloadTheme, pickThemeFile, readClipboardText, startingCss } from "./themeFiles";

/** Calm (the default, stored as `system`) first, then Lively, then Reduced. */
const MOTION_ORDER: readonly MotionPref[] = ["system", "full", "reduced"];

/** Settings → Appearance: the theme, how much moves, and how big text is in terminals. */
export function AppearancePage() {
  const terminalText = useSettings((s) => s.terminalFontSize);
  const themed = useThemeStore((s) => (s.trial?.id ?? s.active) !== "default");
  return (
    <>
      <ThemePicker />
      <Section title="Motion">
        <AnimationRows />
      </Section>
      <Section title="Terminals">
        <SettingRow
          id="terminalText"
          about={
            <span className="block truncate font-mono" style={{ fontSize: terminalText }}>
              ~/teleflock $ herdr agent list
            </span>
          }
        >
          <input
            type="range"
            min={9}
            max={22}
            step={1}
            value={terminalText}
            onChange={(e) => saveSettings({ terminalFontSize: Number(e.target.value) })}
            className="w-40 accent-accent"
            aria-label="Terminal text size"
          />
          <span className="w-10 text-right font-mono text-sm tabular text-ink-2">{terminalText}px</span>
        </SettingRow>
      </Section>
      <More settings={["resetTheme"]}>
        <SettingRow
          id="resetTheme"
          help={
            <p>
              If a theme ever hides TeleFlock, press <Kbd>{THEME_ESCAPE_KEYS}</Kbd> anywhere, or open it with <code className="font-mono">?theme=default</code> in a browser's address.
            </p>
          }
        >
          <Button size="sm" variant="secondary" icon={<RotateCcw />} disabled={!themed} onClick={() => useThemeStore.getState().reset()}>
            Reset
          </Button>
        </SettingRow>
      </More>
    </>
  );
}

/**
 * The themes: premade ones and the user's own CSS (src/design/theme). A custom theme goes on trial when used: it sticks
 * only once kept.
 */
function ThemePicker() {
  const mobile = useIsMobile();
  const active = useThemeStore((s) => s.active);
  const activeCss = useThemeStore((s) => s.activeCss);
  const trial = useThemeStore((s) => s.trial);
  const custom = useThemeStore((s) => s.custom);
  const shown = trial?.id ?? active;
  const [editing, setEditing] = useState<EditorTarget | null>(null);
  const [pasting, setPasting] = useState<{ text: string; name?: string } | null>(null);

  const use = (id: string) => {
    haptic("tick");
    const r = useThemeStore.getState().choose(id);
    if (!r.ok) toast({ title: "Couldn't use this theme", description: r.error, status: "error" });
  };

  const startNew = (baseId: string) => {
    const base = presetById(baseId)?.name ?? custom.find((t) => t.id === baseId)?.name ?? "Theme";
    const name = `${base} custom`;
    setEditing({ name, css: startingCss(baseId, name, custom), base: presetById(baseId) ? baseId : (custom.find((t) => t.id === baseId)?.base ?? "default") });
  };

  const importCss = (text: string, fileName?: string) => {
    const info = inspectThemeCss(text);
    if (hasErrors(info)) {
      setPasting({ text, name: fileName });
      return;
    }
    const base = PRESETS.find((p) => p.name === info.base)?.id ?? "default";
    const r = useThemeStore.getState().create({ name: info.name ?? (fileName ? nameFromFileName(fileName) : "Imported theme"), css: text, base });
    if (!r.ok) return toast({ title: "Couldn't import the theme", description: r.error, status: "error" });
    setPasting(null);
    const name = useThemeStore.getState().custom.find((t) => t.id === r.id)?.name ?? "the theme";
    toast({ title: `Imported “${name}”`, status: "done", action: { label: "Use it", onClick: () => use(r.id) } });
  };

  const importFile = () => {
    pickThemeFile().then(
      (file) => file && importCss(file.text, file.name),
      (err: unknown) => toast({ title: "Couldn't read the file", description: errorMessage(err), status: "error" }),
    );
  };

  const pasteCss = () => {
    void readClipboardText().then((text) => setPasting({ text: text?.trim() ?? "" }));
  };

  return (
    <Section>
      <SettingRow
        id="theme"
        help={<p>A theme of your own starts from any other one and is CSS. It is tried for a few seconds first and stays only when you keep it. Whatever the colours, every state in TeleFlock is written out too.</p>}
        below={
          <>
            {trial && <TrialBanner name={custom.find((t) => t.id === trial.id)?.name ?? "this theme"} until={trial.until} />}
            <div className={cn("grid gap-2.5 pb-1", mobile ? "grid-cols-2" : "grid-cols-[repeat(auto-fill,minmax(150px,1fr))]")} role="radiogroup" aria-label="Theme">
              {PRESETS.map((p) => (
                <ThemeCard key={p.id} id={p.id} name={p.name} note={p.description} css={p.css} selected={shown === p.id} onUse={() => use(p.id)} />
              ))}
              {custom.map((t) => (
                <ThemeCard
                  key={t.id}
                  id={t.id}
                  name={t.name}
                  note={`Custom · from ${presetById(t.base)?.name ?? "a theme"}`}
                  // the confirmed snapshot is what's on screen for the active theme
                  css={t.id === active && !trial ? (activeCss ?? t.css) : t.css}
                  selected={shown === t.id}
                  onUse={() => use(t.id)}
                  menu={<CustomMenu theme={t} onEdit={() => setEditing({ id: t.id, name: t.name, css: t.css, base: t.base })} onDuplicate={() => startNew(t.id)} />}
                />
              ))}
            </div>
          </>
        }
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" icon={<Plus />}>
              New theme
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Start from</DropdownMenuLabel>
            {[...PRESETS, ...custom].map((t) => (
              <DropdownMenuItem key={t.id} onSelect={() => startNew(t.id)}>
                {t.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" icon={<FileUp />}>
              Import
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem icon={<FileUp />} onSelect={importFile}>
              From a .css file…
            </DropdownMenuItem>
            <DropdownMenuItem icon={<ClipboardPaste />} onSelect={pasteCss}>
              Paste CSS…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SettingRow>
      <ThemeEditor target={editing} onClose={() => setEditing(null)} />
      <PasteDialog draft={pasting} onImport={importCss} onClose={() => setPasting(null)} />
    </Section>
  );
}

function ThemeCard({ id, name, note, css, selected, onUse, menu }: { id: string; name: string; note: string; css: string; selected: boolean; onUse(): void; menu?: React.ReactNode }) {
  return (
    <div className={cn("group relative flex min-w-0 flex-col overflow-hidden rounded-lg bg-tile-3 shadow-hairline", selected && "shadow-[inset_0_0_0_2px_var(--color-accent),var(--shadow-glow-accent)]")}>
      <button type="button" role="radio" aria-checked={selected} onClick={onUse} className="focus-ring flex min-w-0 flex-col text-left">
        <ThemeScope id={id} css={css} className="pointer-events-none h-24 overflow-hidden">
          <MiniSpecimen />
        </ThemeScope>
        <span className="flex min-w-0 items-center gap-1.5 px-2.5 pt-2 text-sm font-bold text-ink">
          <span className="truncate">{name}</span>
          {selected && <Check className="size-3.5 shrink-0 text-accent-hi" aria-hidden />}
        </span>
        <span className="mb-2.5 line-clamp-2 px-2.5 text-2xs text-mute">{note}</span>
      </button>
      {menu && <div className="absolute top-1.5 right-1.5 rounded-sm bg-float/90 shadow-hairline">{menu}</div>}
    </div>
  );
}

function CustomMenu({ theme, onEdit, onDuplicate }: { theme: CustomTheme; onEdit(): void; onDuplicate(): void }) {
  const copy = () => {
    navigator.clipboard.writeText(theme.css).then(
      () => toast({ title: `Copied “${theme.name}”`, description: "Paste it into Import → Paste CSS on another device.", status: "done" }),
      (err: unknown) => toast({ title: "Couldn't copy", description: errorMessage(err), status: "error" }),
    );
  };
  const remove = () => {
    useThemeStore.getState().remove(theme.id);
    toast({
      title: `Deleted “${theme.name}”`,
      action: { label: "Undo", onClick: () => useThemeStore.getState().create({ name: theme.name, css: theme.css, base: theme.base }) },
    });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="sm" label={`${theme.name}: more`}>
          <MoreHorizontal />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem icon={<Pencil />} onSelect={onEdit}>
          Edit
        </DropdownMenuItem>
        <DropdownMenuItem icon={<Plus />} onSelect={onDuplicate}>
          Duplicate
        </DropdownMenuItem>
        {canDownloadThemes && (
          <DropdownMenuItem icon={<Download />} onSelect={() => toast({ title: `Saved ${downloadTheme(theme.name, theme.css)}`, description: "In your downloads.", status: "done" })}>
            Export .css file
          </DropdownMenuItem>
        )}
        <DropdownMenuItem icon={<Copy />} onSelect={copy}>
          Copy CSS
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem icon={<Trash2 />} danger onSelect={remove}>
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TrialBanner({ name, until }: { name: string; until: number }) {
  const left = Math.max(0, Math.ceil((until - useNow(1000)) / 1000));
  return (
    <div role="status" className="mb-2 flex flex-wrap items-center gap-2 rounded-md bg-accent/12 px-3 py-2 text-sm text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]">
      <span className="min-w-0 flex-1">
        Trying “{name}”. Keep it? Going back in {left} s.
      </span>
      <Button size="sm" variant="ghost" onClick={() => useThemeStore.getState().goBack()}>
        Go back
      </Button>
      <Button size="sm" onClick={() => useThemeStore.getState().keep()}>
        Keep
      </Button>
    </div>
  );
}

function PasteDialog({ draft, onImport, onClose }: { draft: { text: string; name?: string } | null; onImport(text: string, fileName?: string): void; onClose(): void }) {
  return (
    <Dialog open={draft !== null} onOpenChange={(open) => !open && onClose()}>
      {draft && <PasteBody key={draft.text} draft={draft} onImport={onImport} onClose={onClose} />}
    </Dialog>
  );
}

function PasteBody({ draft, onImport, onClose }: { draft: { text: string; name?: string }; onImport(text: string, fileName?: string): void; onClose(): void }) {
  const mobile = useIsMobile();
  const [text, setText] = useState(draft.text);
  const issues: readonly ThemeIssue[] = text.trim() ? inspectThemeCss(text).issues : [];
  const errors = issues.filter((i) => i.severity === "error");
  return (
    <DialogContent
      title="Import a theme"
      description={draft.name ? `${draft.name} has problems to fix before it can be imported.` : "Paste a theme's CSS. Nothing in it may load from the network."}
      width={720}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!text.trim() || errors.length > 0} onClick={() => onImport(text, draft.name)}>
            Import
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <div className="well rounded-md">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="Theme CSS"
            placeholder={":root {\n  --color-bg: #10141c;\n}"}
            spellCheck={false}
            wrap="off"
            data-autofocus={!mobile || undefined}
            className="block h-[40vh] w-full resize-y bg-transparent px-3 py-2.5 font-mono text-[12px] leading-[1.55] text-ink-2 outline-none placeholder:text-mute-2"
          />
        </div>
        {issues.length > 0 && (
          <ul className="flex max-h-32 flex-col gap-1 overflow-auto text-xs">
            {issues.slice(0, 8).map((i, n) => (
              <li key={`${i.line}:${n}`} className={cn("rounded-sm px-2 py-1", i.severity === "error" ? "bg-error/10 text-error-ink" : "bg-warn/10 text-warn-ink")}>
                <span className="font-mono font-bold">Line {i.line}</span> · {i.message}
              </li>
            ))}
          </ul>
        )}
      </div>
    </DialogContent>
  );
}

/**
 * The motion level, applied live. Where a battery is reported (`power.ts`), "Depends on power" adds a level on battery,
 * which the battery saver may take too; its row says which source powers the device now.
 */
function AnimationRows() {
  const settings = useSettings();
  const power = useMotionPreference((s) => s.power);
  const inForce = useMotionPreference(effectivePreference);
  const onBattery = settings.motionOnBattery ?? null;
  const saver = settings.motionSaver !== false;
  const update = (patch: Partial<Settings>) => {
    // In force at once; the saved settings follow (App's motion sync).
    const next = { ...settings, ...patch };
    useMotionPreference.getState().setMotion({ preference: next.motion, onBattery: next.motionOnBattery ?? null, saver: next.motionSaver !== false });
    saveSettings(patch);
  };
  const levels = MOTION_ORDER.map((m) => ({ value: m, label: MOTION_COPY[m].label }));
  // Offered where a battery is reported; kept while switched on, so it can be switched off.
  const offered = power?.hasBattery === true || onBattery !== null;
  const demo = demoPower();
  return (
    <>
      <SettingRow
        id="animation"
        label={onBattery === null ? undefined : "Animation, plugged in"}
        about={MOTION_COPY[settings.motion].description}
        help={MOTION_ORDER.map((m) => (
          <p key={m}>
            <b className="text-ink">{MOTION_COPY[m].label}.</b> {MOTION_COPY[m].description}
          </p>
        ))}
        wide
      >
        <SegmentedControl<MotionPref>
          value={settings.motion}
          onValueChange={(motion) => update({ motion })}
          options={levels}
          aria-label={onBattery === null ? "Animation" : "Animation while plugged in"}
        />
      </SettingRow>
      {offered && (
        <SettingRow
          id="animationPower"
          about={
            onBattery !== null && power?.hasBattery ? (
              <span className="inline-flex flex-wrap items-center gap-x-1.5" aria-live="polite">
                <PowerNow power={power} saver={saver} /> · {MOTION_COPY[inForce].label}
              </span>
            ) : undefined
          }
          tag={
            demo &&
            power && (
              <button type="button" onClick={() => demo.toggle()} className="relative rounded-xs text-2xs font-bold text-accent-hi touch-hit focus-ring hover:underline">
                {power.onBattery ? "Plug in" : "Unplug"} (demo)
              </button>
            )
          }
        >
          <Switch
            checked={onBattery !== null}
            // Lively plugged in suggests Calm on battery; otherwise the same level until another is picked.
            onCheckedChange={(on) => update({ motionOnBattery: on ? (settings.motion === "full" ? "system" : settings.motion) : undefined })}
            label="Animation depends on power"
          />
        </SettingRow>
      )}
      {offered && onBattery !== null && (
        <Row label="Animation, on battery" wide about={power?.saver !== undefined && saver ? `While unplugged, and while ${SAVER_NAME} is on.` : "While unplugged."}>
          <SegmentedControl<MotionPref> value={onBattery} onValueChange={(motionOnBattery) => update({ motionOnBattery })} options={levels} aria-label="Animation on battery" />
        </Row>
      )}
      {offered && onBattery !== null && power?.saver !== undefined && (
        <Row label={`${SAVER_NAME} counts as on battery`} about="The level on battery then applies while plugged in too.">
          <Switch checked={saver} onCheckedChange={(motionSaver) => update({ motionSaver })} label={`${SAVER_NAME} counts as on battery`} />
        </Row>
      )}
    </>
  );
}

/** What powers the device now, live: plugged in, on battery, or plugged in with the battery saver on when that counts. */
function PowerNow({ power, saver }: { power: PowerSnapshot; saver: boolean }) {
  const [Icon, text] = power.onBattery
    ? [BatteryMedium, "On battery now"]
    : countsAsBattery(power, saver)
      ? [Leaf, `Plugged in, ${SAVER_NAME} on`]
      : [PlugZap, "Plugged in now"];
  return (
    <span className="inline-flex items-center gap-1 font-bold">
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {text}
    </span>
  );
}
