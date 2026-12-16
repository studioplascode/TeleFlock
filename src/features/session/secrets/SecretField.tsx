import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { cn, IconButton, Input, Textarea } from "@/design";

/**
 * A masked field for a secret's value: dots until Reveal, one line or several (a key file). The value
 * lives in the caller's state only (no draft, no autofill, no spell check); a multi-line value is
 * masked by the text-security style while hidden.
 */
export function SecretField({
  id,
  value,
  onChange,
  multiline = false,
  placeholder,
  autoFocus = false,
  onSubmit,
  tone,
}: {
  id?: string;
  value: string;
  onChange(v: string): void;
  multiline?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  /** Enter (one line) or Ctrl/⌘+Enter (several). */
  onSubmit?(): void;
  /** On the sunset ask card. */
  tone?: "sun";
}) {
  const [shown, setShown] = useState(false);
  const reveal = (
    <IconButton label={shown ? "Hide the value" : "Reveal the value"} size="sm" onClick={() => setShown((s) => !s)} className={tone === "sun" ? "text-on-sun" : undefined}>
      {shown ? <EyeOff /> : <Eye />}
    </IconButton>
  );
  const quiet = { autoComplete: "off", autoCorrect: "off", autoCapitalize: "off", spellCheck: false, "data-1p-ignore": "", "data-lpignore": "true", "data-form-type": "other" } as const;
  if (multiline) {
    return (
      <div className="relative">
        <Textarea
          id={id}
          {...quiet}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onSubmit) {
              e.preventDefault();
              onSubmit();
            }
          }}
          placeholder={placeholder}
          autoFocus={autoFocus}
          maxHeight={200}
          aria-label="Secret value"
          className={cn("pr-9 font-mono text-[13px]", !shown && "[-webkit-text-security:disc] [text-security:disc]")}
          boxClassName={tone === "sun" ? "bg-black/20 text-on-sun" : undefined}
        />
        {/* Where the one-line field has it: its touch target (48 px on touch screens) stays inside the field, or the dialog scrolls sideways. */}
        <span className="absolute top-1.5 right-3">{reveal}</span>
      </div>
    );
  }
  return (
    <Input
      id={id}
      {...quiet}
      type={shown ? "text" : "password"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && onSubmit) {
          e.preventDefault();
          onSubmit();
        }
      }}
      placeholder={placeholder}
      autoFocus={autoFocus}
      aria-label="Secret value"
      className="font-mono"
      boxClassName={tone === "sun" ? "bg-black/20 text-on-sun" : undefined}
      trailing={reveal}
    />
  );
}
