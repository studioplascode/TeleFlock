import { ChevronDown, CircleAlert, Copy, CopyPlus, Eye, EyeOff, MoreHorizontal, Pencil, Puzzle, Trash2 } from "lucide-react";
import { memo, type ReactNode, useEffect, useRef } from "react";
import type { RuleInfo } from "@/core/gen";
import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Switch,
  Tile,
  Tooltip,
  useCalmMotion,
  useIsMobile,
} from "@/design";
import { copyText } from "@/features/hosts/CopyCommand";
import { BusyLabel, Fact, Facts, Glyph } from "@/features/plugins/parts";
import { Markdown } from "@/features/session/markdown/Markdown";
import { tildify } from "@/features/workspace/shared/paths";
import { BUILTIN_PROVIDER, INTERRUPT_MODES, offReason, REPEAT_MODES, ruleKey, sourceOf, streamsLabel, switchBlocked, whenOf } from "./model";
import { APPLIES_ICON, Code, SourceChip, WhenChip } from "./parts";

export type RuleAction = "edit" | "view" | "duplicate" | "delete";

export interface RuleRowProps {
  rule: RuleInfo;
  /** Its switch: the requested state while the change is on its way. */
  enabled: boolean;
  /** "Hidden by this project's rule of the same name". */
  hidden: string | null;
  /** The change running on it ("Deleting…"). */
  busy?: string;
  expanded: boolean;
  /** Bumped to bring the row into view and light it up (just saved). */
  flash?: number;
  home?: string;
  hostName: string;
  onToggle(key: string): void;
  onAction(action: RuleAction, rule: RuleInfo): void;
  onEnabled(name: string, enabled: boolean): void;
}

const LEVEL: Record<string, string> = { user: "Every project (user level)", project: "This project" };
const MODE_HINT: Record<string, string> = Object.fromEntries([...INTERRUPT_MODES, ...REPEAT_MODES].map((m) => [m.value, m.hint]));

interface MenuItem {
  id: RuleAction;
  label: string;
  icon: ReactNode;
  danger?: boolean;
}

/** ⋯ and right-click / long-press: Edit (or View), Duplicate to…, Delete. */
function menuItems(rule: RuleInfo, expanded: boolean): MenuItem[][] {
  const first: MenuItem[] = rule.file
    ? [{ id: "edit", label: "Edit", icon: <Pencil /> }]
    : [{ id: "view", label: expanded ? "Hide" : "View", icon: expanded ? <EyeOff /> : <Eye /> }];
  first.push({ id: "duplicate", label: "Duplicate to…", icon: <CopyPlus /> });
  return rule.file ? [first, [{ id: "delete", label: "Delete…", icon: <Trash2 />, danger: true }]] : [first];
}

/** Monospace lines (patterns, ast-grep, globs). */
function MonoList({ items }: { items: readonly string[] }) {
  return (
    <span className="flex flex-col gap-0.5">
      {items.map((x) => (
        <code key={x} className="font-mono text-2xs break-all text-ink-2">
          {x}
        </code>
      ))}
    </span>
  );
}

/**
 * One rule (memoized): name, how it applies, where it comes from (read-only ones), why it is off or
 * hidden, what keeps omp from using it; the switch (every rule of its name on the host), ⋯ and a
 * long-press / right-click menu. Expands to its text (rendered) and every field omp reads.
 */
export const RuleRow = memo(function RuleRow({ rule, enabled, hidden, busy, expanded, flash, home, hostName, onToggle, onAction, onEnabled }: RuleRowProps) {
  const mobile = useIsMobile();
  const calm = useCalmMotion();
  const tile = useRef<HTMLDivElement>(null);
  const key = ruleKey(rule);
  const when = whenOf(rule);
  const Icon = APPLIES_ICON[rule.applies];
  const source = sourceOf(rule);
  const blocked = switchBlocked(rule);
  const off = !enabled;
  const dim = off || !!hidden;
  const builtin = rule.provider === BUILTIN_PROVIDER;

  useEffect(() => {
    if (flash) tile.current?.scrollIntoView({ block: "center", behavior: calm ? "auto" : "smooth" });
  }, [flash, calm]);

  const groups = menuItems(rule, expanded);
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={`More for ${rule.name}`} size={mobile ? "md" : "sm"} disabled={!!busy}>
          <MoreHorizontal />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {groups.map((items, i) => [
          i > 0 && <DropdownMenuSeparator key={`sep${i}`} />,
          ...items.map((m) => (
            <DropdownMenuItem key={m.id} icon={m.icon} danger={m.danger} onSelect={() => onAction(m.id, rule)}>
              {m.label}
            </DropdownMenuItem>
          )),
        ])}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const switchLabel = blocked ?? `Switches every rule named “${rule.name}” on ${hostName} ${enabled ? "off" : "on"}`;
  const toggle = (
    <Tooltip content={switchLabel}>
      {/* A disabled switch gets no pointer events: the span keeps the tooltip. */}
      <span className="inline-flex shrink-0">
        <Switch checked={enabled} disabled={!!busy || (!!blocked && !enabled)} onCheckedChange={(v) => onEnabled(rule.name, v)} label={enabled ? `Switch ${rule.name} off` : `Switch ${rule.name} on`} />
      </span>
    </Tooltip>
  );

  const notes: ReactNode[] = [];
  if (rule.off) notes.push(<span key="off">{offReason(rule.off)}</span>);
  if (hidden) notes.push(<span key="hidden">{hidden}</span>);
  const chips = (
    <>
      <WhenChip when={when} className={cn(dim && "opacity-70")} />
      {source && <SourceChip label={source.label} title={source.title} icon={rule.plugin ? <Puzzle /> : undefined} />}
    </>
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={!!busy}>
        <Tile ref={tile} data-rule-row={key} variant="flat" className={cn("bg-ink/[0.022] px-3.5 py-3 transition-colors hover:bg-ink/[0.035] md:px-4", dim && "bg-ink/[0.012]")}>
          {flash ? (
            <span
              key={flash}
              aria-hidden
              className="tf-keep pointer-events-none absolute inset-0 animate-[tf-flash_1.6s_ease-out_0.3s_both] rounded-tile bg-accent/[0.05] shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-accent)_70%,transparent),0_0_28px_-6px_color-mix(in_srgb,var(--color-accent)_50%,transparent)]"
            />
          ) : null}
          <div className="flex items-center gap-3">
            <button type="button" aria-expanded={expanded} onClick={() => onToggle(key)} className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-ring">
              <Glyph dim={dim} className={cn(rule.applies === "never" && "text-warn")}>
                <Icon />
              </Glyph>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-2">
                  <span className={cn("min-w-0 truncate font-mono text-sm font-bold", dim ? "text-ink-2" : "text-ink", hidden && "line-through decoration-mute-2/60")}>{rule.name}</span>
                  {!mobile && chips}
                  {busy && <BusyLabel label={busy} />}
                </span>
                <span className={cn("text-2xs text-mute-2", expanded ? "line-clamp-3" : "truncate")} title={rule.description}>
                  {rule.description || (rule.applies === "always" ? "In every session's system prompt" : "No description")}
                </span>
                {mobile && <span className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">{chips}</span>}
                {notes.length > 0 && <span className="flex min-w-0 flex-wrap gap-x-2 text-2xs font-semibold text-mute">{notes}</span>}
                {rule.problem && (
                  <span className="flex min-w-0 items-start gap-1 text-2xs font-semibold text-warn">
                    <CircleAlert className="mt-px size-3 shrink-0" aria-hidden />
                    <span className={expanded ? "break-words" : "truncate"}>{rule.problem}</span>
                  </span>
                )}
              </span>
            </button>
            {toggle}
            {menu}
            {!mobile && <ChevronDown className={cn("size-4 shrink-0 text-mute-2 transition-transform", expanded && "rotate-180")} aria-hidden onClick={() => onToggle(key)} />}
          </div>
          {expanded && (
            <div className="mt-3.5 flex flex-col gap-3.5 border-t border-line pt-3.5 md:pl-12">
              {rule.body.trim() ? (
                <div className="max-h-[420px] overflow-auto rounded-md bg-ink/[0.025] px-3.5 py-2.5 shadow-hairline">
                  <Markdown text={rule.body} className="text-[13px]" />
                </div>
              ) : (
                <p className="text-xs text-warn">Its text is empty: sessions get nothing from it.</p>
              )}
              <Facts>
                {rule.description && <Fact label="Description">{rule.description}</Fact>}
                {rule.globs.length > 0 && (
                  <Fact label="Files">
                    <MonoList items={rule.globs} />
                  </Fact>
                )}
                {rule.condition.length > 0 && (
                  <Fact label={rule.question ? "Asked when" : "Patterns"}>
                    <MonoList items={rule.condition} />
                  </Fact>
                )}
                {rule.astCondition.length > 0 && (
                  <Fact label="ast-grep">
                    <MonoList items={rule.astCondition} />
                  </Fact>
                )}
                {rule.question && <Fact label="Judge asks">{rule.question}</Fact>}
                {rule.applies === "trigger" && (
                  <Fact label="Watches">
                    {streamsLabel(rule.scope)}
                    {rule.scope.length > 0 && (
                      <>
                        {" "}
                        (<Code>{rule.scope.join(", ")}</Code>)
                      </>
                    )}
                  </Fact>
                )}
                {rule.agents.length > 0 && <Fact label="Agents">{rule.agents.join(", ")}</Fact>}
                {rule.interruptMode && (
                  <Fact label="Interrupts">
                    <Code>{rule.interruptMode}</Code> {MODE_HINT[rule.interruptMode] && `· ${MODE_HINT[rule.interruptMode]}`}
                  </Fact>
                )}
                {rule.repeatMode && (
                  <Fact label="Repeats">
                    <Code>{rule.repeatMode}</Code> {MODE_HINT[rule.repeatMode] && `· ${MODE_HINT[rule.repeatMode]}`}
                  </Fact>
                )}
                <Fact label="File">
                  {builtin ? (
                    "Built into omp"
                  ) : (
                    <span className="inline-flex max-w-full items-center gap-1">
                      <code className="min-w-0 truncate font-mono text-2xs" title={rule.path}>
                        {tildify(rule.path, home)}
                      </code>
                      <IconButton size="sm" label="Copy the path" onClick={() => copyText(rule.path, "Path")}>
                        <Copy />
                      </IconButton>
                    </span>
                  )}
                </Fact>
                <Fact label="From">
                  {rule.providerName || rule.provider}
                  {rule.plugin && ` · ${rule.plugin}`}
                  {LEVEL[rule.level] && ` · ${LEVEL[rule.level]}`}
                </Fact>
              </Facts>
              <div className="flex flex-wrap items-center gap-2">
                {rule.file && (
                  <Button size="sm" variant="secondary" icon={<Pencil />} disabled={!!busy} onClick={() => onAction("edit", rule)}>
                    Edit
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon={<CopyPlus />} disabled={!!busy} onClick={() => onAction("duplicate", rule)}>
                  Duplicate to…
                </Button>
                {rule.file && (
                  <Button size="sm" variant="ghost" icon={<Trash2 />} loading={busy === "Deleting…"} disabled={!!busy} onClick={() => onAction("delete", rule)}>
                    Delete
                  </Button>
                )}
                {!rule.file && source && <span className="text-2xs text-mute-2">{source.title}</span>}
              </div>
            </div>
          )}
        </Tile>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {groups.map((items, i) => [
          i > 0 && <ContextMenuSeparator key={`sep${i}`} />,
          ...items.map((m) => (
            <ContextMenuItem key={m.id} icon={m.icon} danger={m.danger} onSelect={() => onAction(m.id, rule)}>
              {m.label}
            </ContextMenuItem>
          )),
        ])}
      </ContextMenuContent>
    </ContextMenu>
  );
});
