import { Plus, X } from "lucide-react";
import { type ClipboardEvent, type KeyboardEvent, useRef, useState } from "react";
import { Button, cn, IconButton, Input } from "@/design";

/** The design system's field well (`@/design` Field), for controls it has no component for. */
const WELL =
  "well rounded-md text-sm text-ink transition-[box-shadow,background-color] duration-200 hover:bg-well-2 focus-within:shadow-[inset_0_0_0_1.5px_var(--color-accent),0_0_0_4px_color-mix(in_srgb,var(--color-accent)_18%,transparent)]";

/**
 * Tokens as chips (globs, scope tokens, agent names): Enter or leaving the field adds what is typed,
 * a pasted list adds a chip per line, Backspace in the empty field takes the last one back. Tokens
 * keep their commas: omp's globs and scopes have them (`*.{ts,tsx}`).
 */
export function ChipsInput({
  id,
  value,
  onChange,
  placeholder,
  suggestions = [],
  problem,
}: {
  id?: string;
  value: readonly string[];
  onChange(next: string[]): void;
  placeholder?: string;
  /** Offered under the field while not added. */
  suggestions?: readonly string[];
  /** Why a token is wrong (shown on its chip); null when it is fine. */
  problem?(token: string): string | null;
}) {
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const add = (raw: string) => {
    const items = raw
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length) onChange([...new Set([...value, ...items])]);
    setDraft("");
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      add(draft);
    } else if (e.key === "Backspace" && draft === "" && value.length > 0) {
      e.preventDefault();
      const last = value[value.length - 1] as string;
      onChange(value.slice(0, -1));
      setDraft(last);
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!text.includes("\n")) return;
    e.preventDefault();
    add(`${draft}${text}`);
  };
  const offered = suggestions.filter((s) => !value.includes(s));
  const problems = value.map((v) => problem?.(v) ?? null);
  return (
    <div className="flex flex-col gap-1.5">
      {/* A click on the well's empty part focuses its input. */}
      <div className={cn(WELL, "flex min-h-10 flex-wrap items-center gap-1.5 px-2 py-1.5")} onClick={() => input.current?.focus()}>
        {value.map((v, i) => (
          <span
            key={v}
            title={problems[i] ?? undefined}
            className={cn(
              "inline-flex h-6 max-w-full items-center gap-1 rounded-full pr-0.5 pl-2 font-mono text-[11px] font-semibold",
              problems[i] ? "bg-error/14 text-error-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_40%,transparent)]" : "bg-ink/[0.07] text-ink-2 shadow-hairline",
            )}
          >
            <span className="truncate">{v}</span>
            <button
              type="button"
              aria-label={`Remove ${v}`}
              onClick={(e) => {
                e.stopPropagation();
                onChange(value.filter((x) => x !== v));
              }}
              className="grid size-5 shrink-0 place-items-center rounded-full text-mute focus-ring hover:bg-ink/10 hover:text-ink [&_svg]:size-3"
            >
              <X />
            </button>
          </span>
        ))}
        <input
          id={id}
          ref={input}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={() => add(draft)}
          placeholder={value.length ? undefined : placeholder}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="h-7 min-w-24 flex-1 bg-transparent px-1 font-mono text-xs outline-none placeholder:font-sans placeholder:text-mute-2"
        />
      </div>
      {problems.some(Boolean) && <p className="text-xs font-semibold text-error">{problems.find(Boolean)}</p>}
      {offered.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {offered.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => onChange([...value, s])}
              className="inline-flex h-6 items-center gap-1 rounded-full px-2 font-mono text-[11px] font-semibold text-mute shadow-hairline transition-colors focus-ring hover:bg-ink/6 hover:text-ink [&_svg]:size-3"
            >
              <Plus aria-hidden />
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A list of patterns, one per row (regexes, ast-grep), each checked as you type. */
export function PatternList({
  value,
  onChange,
  problem,
  placeholder,
  addLabel,
  label,
}: {
  value: readonly string[];
  onChange(next: string[]): void;
  problem?(pattern: string): string | null;
  placeholder?: string;
  addLabel: string;
  /** The rows' accessible name ("Pattern 2"). */
  label: string;
}) {
  const rows = value.length ? value : [""];
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((v, i) => {
        const err = v.trim() ? (problem?.(v) ?? null) : null;
        return (
          // A row is its place in the list: typing changes its text, not its identity.
          <div key={i} className="flex flex-col gap-1">
            <Input
              aria-label={`${label} ${i + 1}`}
              value={v}
              onChange={(e) => onChange(rows.map((x, j) => (j === i ? e.target.value : x)))}
              placeholder={placeholder}
              invalid={!!err}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              className="font-mono text-xs"
              trailing={
                rows.length > 1 || v ? (
                  <IconButton size="sm" label={`Remove ${label.toLowerCase()} ${i + 1}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                    <X />
                  </IconButton>
                ) : null
              }
            />
            {err && <p className="text-xs font-semibold break-words text-error">{err}</p>}
          </div>
        );
      })}
      <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => onChange([...rows, ""])} className="self-start">
        {addLabel}
      </Button>
    </div>
  );
}
