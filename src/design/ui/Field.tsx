import { type InputHTMLAttributes, type ReactNode, type Ref, type TextareaHTMLAttributes, useId } from "react";
import { cn } from "../lib/cn";

const fieldBox =
  "well rounded-md text-sm text-ink transition-[box-shadow,background-color] duration-200 placeholder:text-mute-2 hover:bg-well-2 focus-within:shadow-[inset_0_0_0_1.5px_var(--color-accent),0_0_0_4px_color-mix(in_srgb,var(--color-accent)_18%,transparent)] has-[input:disabled,textarea:disabled]:opacity-50 aria-[invalid=true]:shadow-[inset_0_0_0_1.5px_var(--color-error)]";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Icon or text before the value (e.g. a search icon). */
  leading?: ReactNode;
  /** Icon/Kbd/button after the value. */
  trailing?: ReactNode;
  /** Classes for the outer box (the <input> gets `className`). */
  boxClassName?: string;
  /** No well and no size of its own: `boxClassName` and `className` draw it (on the ask card's sunset background, as one of its chips). */
  bare?: boolean;
  invalid?: boolean;
  ref?: Ref<HTMLInputElement>;
}

/** Text input in a well. Focus draws the omp-purple ring on the whole box. */
export function Input({ leading, trailing, boxClassName, className, bare, invalid, ...rest }: InputProps) {
  return (
    <div
      aria-invalid={invalid || undefined}
      className={cn(!bare && [fieldBox, "h-10 items-center gap-2 px-3 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-mute-2"], "flex", boxClassName)}
    >
      {leading}
      <input
        aria-invalid={invalid || undefined}
        data-autofocus={rest.autoFocus || undefined}
        className={cn("min-w-0 flex-1 placeholder-shown:text-ellipsis", !bare && "h-full bg-transparent outline-none placeholder:text-mute-2 focus-visible:outline-none", className)}
        {...rest}
      />
      {trailing}
    </div>
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Grow with content up to this many px, or this CSS length (default 240). */
  maxHeight?: number | string;
  boxClassName?: string;
  /** No well of its own: `boxClassName` draws the box (on the ask card's sunset background). */
  bare?: boolean;
  invalid?: boolean;
  /** Toolbar row rendered under the text (composer buttons). */
  footer?: ReactNode;
  /**
   * Drawn under the text and over the box's background, positioned against the box (a composer's reference
   * chips, a mirror of the text that lays out as it does).
   */
  backdrop?: ReactNode;
  ref?: Ref<HTMLTextAreaElement>;
}

/** Auto-growing textarea (CSS field-sizing) in a well. */
export function Textarea({ maxHeight = 240, boxClassName, className, bare, invalid, footer, backdrop, style, ...rest }: TextareaProps) {
  return (
    <div aria-invalid={invalid || undefined} className={cn(!bare && fieldBox, "flex flex-col px-3 py-2.5", backdrop !== undefined && "relative", boxClassName)}>
      {backdrop}
      <textarea
        aria-invalid={invalid || undefined}
        data-autofocus={rest.autoFocus || undefined}
        className={cn(
          // a tap target: 32 px tall at least on a touch screen, as fields are
          "min-h-[1.5lh] w-full resize-none bg-transparent leading-normal outline-none [field-sizing:content] placeholder:text-mute-2 focus-visible:outline-none [@media(hover:none)]:min-h-[max(1.5lh,32px)]",
          // Positioned: it paints over the backdrop, which is positioned too.
          backdrop !== undefined && "relative",
          className,
        )}
        style={{ maxHeight, ...style }}
        {...rest}
      />
      {footer && <div className="mt-2 flex items-center gap-1.5">{footer}</div>}
    </div>
  );
}

export interface FieldProps {
  label: ReactNode;
  /** Right-aligned hint in the label row (e.g. "auto", "required"). */
  hint?: ReactNode;
  /** Help or error text under the control. */
  description?: ReactNode;
  error?: ReactNode;
  className?: string;
  /** Receives the generated id; put it on the control. */
  children: (id: string) => ReactNode;
}

/** Label + control + help text, wired up with ids. */
export function Field({ label, hint, description, error, className, children }: FieldProps) {
  const id = useId();
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="flex items-center gap-2 text-2xs font-bold tracking-[0.02em] text-mute">
        {label}
        {hint && <span className="ml-auto font-semibold text-mute-2">{hint}</span>}
      </label>
      {children(id)}
      {error ? (
        <p className="text-xs font-semibold text-error">{error}</p>
      ) : (
        description && <p className="text-xs text-mute-2">{description}</p>
      )}
    </div>
  );
}
