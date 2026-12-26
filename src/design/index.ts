/**
 * TeleFlock design system. Import everything from "@/design".
 * CSS entry (tokens, utilities, keyframes): "@/design/styles/index.css" — imported once in main.tsx.
 */

// tokens & helpers
export { STATUS, STATUSES, radius, z } from "./tokens";
export type { Status, StatusMeta } from "./tokens";
export { cn } from "./lib/cn";
export { useNow, onFrame } from "./lib/clock";
export type { FrameCallback } from "./lib/clock";
export { useMediaQuery, useIsMobile, useSideways, useFinePointer, useInView, useMinWidth, useIdleReady, useStepFit, useWindowEvent, type FitMeasure, readableText, readableWidth } from "./lib/hooks";
export { watchNear } from "./lib/inView";
export { textZoom, unzoomed, useTextZoom } from "./lib/textZoom";
export { openDialogs, useDialogFocus, useFocusReturn } from "./lib/focus";
export { ownPress } from "./lib/keys";
export { scrolledSideways, startsSwipe, useSideDrag } from "./lib/sideways";
export { isTauri, isAndroid, isWindows, onPhone, phoneLayout, hasCustomWindowChrome } from "./lib/platform";
export { saveBlob, savesThroughDialog } from "./lib/download";
export { isWindowActive, isWindowVisible, onWindowActive, onWindowVisible, useWindowActive, useWindowVisible } from "./lib/windowActive";
export { formatElapsed, formatAge, formatCompact, formatUsd, formatInt } from "./lib/format";
export { CONTEXT_HOT_PCT, contextHint, contextLabel, contextPct, formatContextPct, formatTokens, readContext, type ContextLike, type ContextReading } from "./lib/context";
export { hashString, seededRandom } from "./lib/hash";
export { DesignProvider } from "./DesignProvider";

// themes
export { startTheme, useThemeVersion, onThemeChange, readThemeVar, readThemeColor, resolveColor, readThemeDefaults, previewCss, PREVIEW_STYLE_ATTR, THEME_ESCAPE_KEYS } from "./theme/apply";
export { over, parseColor, withAlpha } from "./theme/color";
export { useThemeStore, THEME_STORAGE_KEY } from "./theme/store";
export type { ThemeStore, ThemeResult } from "./theme/store";
export { PRESETS, DEFAULT_THEME_ID, presetById } from "./theme/presets";
export type { ThemePreset } from "./theme/presets";
export { MAX_CUSTOM_THEMES, TRIAL_MS, shownThemeId, customById } from "./theme/model";
export type { CustomTheme, ThemeTrial } from "./theme/model";
export { inspectThemeCss, hasErrors, themeTemplate, withThemeName, themeFileName, nameFromFileName, MAX_THEME_LENGTH } from "./theme/css";
export type { ThemeIssue, ThemeCssInfo } from "./theme/css";
export { THEME_VAR_GROUPS, THEME_VARS, TERMINAL_KEYS, ANSI_VARS } from "./theme/vars";
export type { ThemeVar, ThemeVarGroup } from "./theme/vars";

// motion & liveness
export { spring, tween, pressMotion, fadeRise, popIn } from "./motion/springs";
export { MotionProvider, useCalmMotion, useLivelyMotion, useMotionLevel } from "./motion/MotionProvider";
export { useMotionPreference, applyInitialMotionAttribute, effectivePreference, countsAsBattery } from "./motion/preference";
export type { MotionPreference, MotionLevel, MotionSetting, PowerSnapshot } from "./motion/preference";
export { useActivity, tierForRate, BREATH_SECONDS } from "./motion/activity";
export type { ActivityTier } from "./motion/activity";
export { StatusOrb } from "./motion/StatusOrb";
export type { StatusOrbProps } from "./motion/StatusOrb";
export { ProgressRing } from "./motion/ProgressRing";
export { Heartbeat } from "./motion/Heartbeat";
export type { HeartbeatProps } from "./motion/Heartbeat";
export { StreamText, Caret, Shimmer } from "./motion/StreamText";
export { NumberTicker } from "./motion/NumberTicker";
export { Elapsed } from "./motion/Elapsed";
export { TiltCard } from "./motion/TiltCard";
export { GlowBorder } from "./motion/GlowBorder";
export { AmbientGlow, moodFor } from "./motion/AmbientGlow";
export type { AmbientMood } from "./motion/AmbientGlow";
export { Swarm } from "./motion/Swarm";
export { Sparkline } from "./motion/Sparkline";
export { FlockSky } from "./motion/FlockSky";
export { Skeleton } from "./motion/Skeleton";
export { CardFlight, FlightGroup, AnimatePresence } from "./motion/layout";
export { morphTo, MORPH_PARTS } from "./motion/morph";
export type { MorphPart } from "./motion/morph";

// brand
export { LogoMark, Wordmark } from "./brand/Logo";
export { AgentGlyph, agentGlyphTheme } from "./brand/AgentGlyph";

// primitives
export { Button, IconButton } from "./ui/Button";
export type { ButtonProps, ButtonVariant, ButtonSize, IconButtonProps } from "./ui/Button";
export { Chip, Badge, CountBadge, Kbd, StatusPill } from "./ui/Chip";
export { CutName } from "./ui/CutName";
export { SpareText } from "./ui/SpareText";
export { Tile, Card } from "./ui/Tile";
export type { TileVariant } from "./ui/Tile";
export { Input, Textarea, Field } from "./ui/Field";
export type { InputProps, TextareaProps } from "./ui/Field";
export { Select } from "./ui/Select";
export type { SelectOption } from "./ui/Select";
export { Switch } from "./ui/Switch";
export { SegmentedControl } from "./ui/SegmentedControl";
export type { SegmentOption } from "./ui/SegmentedControl";
export { Tabs, TabsList, TabsTrigger, TabsContent } from "./ui/Tabs";
export { Tooltip, TooltipProvider } from "./ui/Tooltip";
export { Dialog, DialogClose, DialogContent, overlayClass } from "./ui/Dialog";
export { BottomSheet } from "./ui/BottomSheet";
export { Popover, PopoverTrigger, PopoverAnchor, PopoverClose, PopoverContent } from "./ui/Popover";
export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuGroup,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuGroup,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
} from "./ui/Menu";
export { Toaster, announce, toast, dismissToast, toastAnchorsChanged, toastWhile, useToastStore } from "./ui/Toast";
export type { ToastInput } from "./ui/Toast";
export { ScrollArea } from "./ui/ScrollArea";
export { EmptyState } from "./ui/EmptyState";
export { Spinner } from "./ui/Spinner";
export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandSeparator,
} from "./ui/Command";
export { TitleBar } from "./ui/TitleBar";
export { PageHeader } from "./ui/PageHeader";
export type { PageHeaderProps } from "./ui/PageHeader";
export { Lightbox, LightboxTrigger } from "./ui/Lightbox";
export type { LightboxImage, LightboxProps, LightboxTriggerProps } from "./ui/Lightbox";
