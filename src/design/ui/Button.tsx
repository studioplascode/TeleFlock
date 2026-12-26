import { Slot } from "@radix-ui/react-slot";
import { type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { cn } from "../lib/cn";
import { isWriting } from "../lib/focus";
import { Spinner } from "./Spinner";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "sunset";
export type ButtonSize = "sm" | "md" | "lg";

// Native-disabled buttons keep pointer events so they show the not-allowed cursor (base.css) instead of
// passing the hover/click through to whatever sits underneath (e.g. a clickable card).
const base =
  "relative inline-flex items-center justify-center gap-2 font-bold whitespace-nowrap select-none pressable touch-hit focus-ring disabled:opacity-45 aria-disabled:pointer-events-none aria-disabled:opacity-45";

const variants: Record<ButtonVariant, string> = {
  primary:
    "bg-omp text-on-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.28),var(--shadow-glow-accent)] hover:brightness-110 active:brightness-95",
  secondary: "bg-tile-4 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] hover:bg-tile-5",
  ghost: "text-mute hover:bg-ink/6 hover:text-ink",
  danger:
    "bg-error/12 text-error-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_35%,transparent)] hover:bg-error hover:text-on-error disabled:hover:bg-error/12 disabled:hover:text-error-ink",
  sunset: "bg-sun text-on-sun shadow-[inset_0_1px_0_rgb(255_255_255/0.3),var(--shadow-glow-sun)] hover:brightness-110",
};

const sizes: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-xs rounded-sm [&_svg]:size-3.5",
  md: "h-10 px-4 text-sm rounded-md [&_svg]:size-4",
  lg: "h-12 px-5 text-md rounded-lg [&_svg]:size-[18px]",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner, sets aria-busy and blocks clicks. */
  loading?: boolean;
  /** Render as the child element (e.g. an <a>) with button styling. */
  asChild?: boolean;
  /** Icon before the label. */
  icon?: ReactNode;
  /** Icon/kbd after the label. */
  trailing?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * The keys of a question's main button, which has the focus as it opens. The Enter that opened it, still held down, is no
 * answer. Nor is what somebody writes on who hasn't seen the question: at their first letter the focus goes to the dialog,
 * so the next Space or Enter presses nothing.
 */
function answerKeys(e: KeyboardEvent<HTMLButtonElement>): void {
  if (e.repeat && e.key === "Enter") e.preventDefault();
  else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) e.currentTarget.closest<HTMLElement>("[role='dialog'], [role='alertdialog']")?.focus();
}

/** Buttons. primary = omp gradient, sunset = needs-you actions, danger = destructive. */
export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  asChild = false,
  icon,
  trailing,
  className,
  children,
  disabled,
  type,
  ...rest
}: ButtonProps) {
  const cls = cn(base, variants[variant], sizes[size], className);
  if (asChild) {
    return (
      <Slot className={cls} {...rest}>
        {children}
      </Slot>
    );
  }
  return (
    <button
      type={type ?? "button"}
      className={cls}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      data-autofocus={rest.autoFocus || undefined}
      onKeyDown={rest.autoFocus ? answerKeys : undefined}
      {...rest}
      // React's own, at the mount: before the dialog gives the focus to anybody (`focusInto`).
      autoFocus={rest.autoFocus && !isWriting()}
    >
      {/* In the text's colour: omp's gradient is lost on the primary and sunset buttons, which wear it themselves. */}
      {loading ? <Spinner size={size === "lg" ? 18 : 14} className="[&_path]:stroke-current" /> : icon}
      {children}
      {trailing}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Required accessible name (also used as the native tooltip). */
  label: string;
  variant?: "ghost" | "secondary" | "primary" | "sunset" | "danger";
  size?: ButtonSize;
  /** Small count/attention badge in the corner. */
  badge?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

const iconSizes: Record<ButtonSize, string> = {
  sm: "size-7 rounded-sm [&_svg]:size-3.5",
  md: "size-[34px] rounded-md [&_svg]:size-4",
  lg: "size-10 rounded-md [&_svg]:size-[18px]",
};

/** Square icon-only button with a required label. */
export function IconButton({ label, variant = "ghost", size = "md", badge, className, children, type, ...rest }: IconButtonProps) {
  return (
    <button
      type={type ?? "button"}
      aria-label={label}
      title={label}
      className={cn(base, variants[variant], iconSizes[size], "shrink-0 px-0", className)}
      {...rest}
    >
      {children}
      {badge !== undefined && badge !== null && (
        <span className="pointer-events-none absolute -top-0.5 -right-0.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-sun px-1 text-[10.5px] leading-none font-extrabold text-on-sun shadow-[0_0_0_3px_var(--color-chrome),0_4px_14px_color-mix(in_srgb,var(--color-sun-2)_60%,transparent)]">
          {badge}
        </span>
      )}
    </button>
  );
}
