import * as RadixContext from "@radix-ui/react-context-menu";
import * as RadixDropdown from "@radix-ui/react-dropdown-menu";
import { Check, ChevronRight } from "lucide-react";
import { createContext, type ReactNode, useContext, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { popperFocus } from "../lib/focus";

// Scrolls instead of running off a short window (Radix exposes the space left on the chosen side).
const contentCls =
  "tf-pop z-popover min-w-52 overflow-x-hidden overflow-y-auto overscroll-contain rounded-lg bg-[linear-gradient(180deg,var(--color-pop-1),var(--color-pop-2))] p-1.5 text-sm shadow-[var(--shadow-d3),inset_0_0_0_1px_var(--color-line-2)] outline-none";
const itemCls =
  "relative flex h-9 cursor-pointer items-center gap-2.5 rounded-sm px-2.5 font-semibold text-ink-2 outline-none select-none data-[disabled]:opacity-40 data-[highlighted]:bg-ink/7 data-[highlighted]:text-ink [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-mute data-[highlighted]:[&_svg]:text-ink";
const dangerCls = "text-error-ink data-[highlighted]:bg-error/15 data-[highlighted]:text-error-ink [&_svg]:text-error-ink";
const labelCls = "px-2.5 pt-2 pb-1 kicker";
const sepCls = "mx-1 my-1.5 h-px bg-line-2";

interface ItemExtras {
  icon?: ReactNode;
  /** Shortcut text on the right ("Ctrl K"). */
  shortcut?: string;
  danger?: boolean;
}

function ItemBody({ icon, shortcut, children }: ItemExtras & { children?: ReactNode }) {
  return (
    <>
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {shortcut && <span className="ml-4 font-mono text-2xs text-mute-2">{shortcut}</span>}
    </>
  );
}

/* ---------- DropdownMenu ---------- */
/** Opens and closes the menu around it: what a tap on its trigger does. */
const Toggle = createContext<() => void>(() => {});

export function DropdownMenu({ open, defaultOpen = false, onOpenChange, ...rest }: RadixDropdown.DropdownMenuProps) {
  const [own, setOwn] = useState(defaultOpen);
  const shown = open ?? own;
  const set = (to: boolean) => {
    setOwn(to);
    onOpenChange?.(to);
  };
  return (
    <Toggle value={() => set(!shown)}>
      <RadixDropdown.Root open={shown} onOpenChange={set} {...rest} />
    </Toggle>
  );
}

/**
 * Opens on a mouse's press, and on a finger's tap. (Radix opens on any press: a finger that went down on a ⋯ to scroll the
 * list it stands in had the menu open before it moved, and the open menu kept the list from scrolling.)
 */
export function DropdownMenuTrigger({ onPointerDown, onClick, ...rest }: RadixDropdown.DropdownMenuTriggerProps) {
  const toggle = useContext(Toggle);
  const finger = useRef(false);
  return (
    <RadixDropdown.Trigger
      onPointerDown={(e) => {
        onPointerDown?.(e);
        finger.current = e.pointerType === "touch";
        // Radix leaves a prevented press alone; the browser still makes a click of a tap.
        if (finger.current) e.preventDefault();
      }}
      onClick={(e) => {
        onClick?.(e);
        if (finger.current && !e.defaultPrevented) toggle();
        finger.current = false;
      }}
      {...rest}
    />
  );
}

export const DropdownMenuGroup = RadixDropdown.Group;

export function DropdownMenuContent({ className, sideOffset = 6, collisionPadding = 12, onCloseAutoFocus, ...rest }: RadixDropdown.DropdownMenuContentProps) {
  return (
    <RadixDropdown.Portal>
      <RadixDropdown.Content
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(contentCls, "max-h-(--radix-dropdown-menu-content-available-height)", className)}
        {...popperFocus(onCloseAutoFocus)}
        {...rest}
      />
    </RadixDropdown.Portal>
  );
}

export function DropdownMenuItem({ icon, shortcut, danger, className, children, ...rest }: RadixDropdown.DropdownMenuItemProps & ItemExtras) {
  return (
    <RadixDropdown.Item className={cn(itemCls, danger && dangerCls, className)} {...rest}>
      <ItemBody icon={icon} shortcut={shortcut}>
        {children}
      </ItemBody>
    </RadixDropdown.Item>
  );
}

export function DropdownMenuCheckboxItem({ className, children, ...rest }: RadixDropdown.DropdownMenuCheckboxItemProps) {
  return (
    <RadixDropdown.CheckboxItem className={cn(itemCls, "pl-8", className)} {...rest}>
      <RadixDropdown.ItemIndicator className="absolute left-2.5">
        <Check className="!text-accent" />
      </RadixDropdown.ItemIndicator>
      {children}
    </RadixDropdown.CheckboxItem>
  );
}

export function DropdownMenuLabel({ className, ...rest }: RadixDropdown.DropdownMenuLabelProps) {
  return <RadixDropdown.Label className={cn(labelCls, className)} {...rest} />;
}

export function DropdownMenuSeparator({ className, ...rest }: RadixDropdown.DropdownMenuSeparatorProps) {
  return <RadixDropdown.Separator className={cn(sepCls, className)} {...rest} />;
}

/* ---------- ContextMenu (right-click / long-press) ---------- */
export const ContextMenu = RadixContext.Root;
export const ContextMenuTrigger = RadixContext.Trigger;
export const ContextMenuGroup = RadixContext.Group;

export function ContextMenuContent({ className, collisionPadding = 12, onCloseAutoFocus, ...rest }: RadixContext.ContextMenuContentProps) {
  return (
    <RadixContext.Portal>
      <RadixContext.Content
        collisionPadding={collisionPadding}
        className={cn(contentCls, "max-h-(--radix-context-menu-content-available-height)", className)}
        {...popperFocus(onCloseAutoFocus)}
        {...rest}
      />
    </RadixContext.Portal>
  );
}

export function ContextMenuItem({ icon, shortcut, danger, className, children, ...rest }: RadixContext.ContextMenuItemProps & ItemExtras) {
  return (
    <RadixContext.Item className={cn(itemCls, danger && dangerCls, className)} {...rest}>
      <ItemBody icon={icon} shortcut={shortcut}>
        {children}
      </ItemBody>
    </RadixContext.Item>
  );
}

export const ContextMenuSub = RadixContext.Sub;

/** An item that opens a menu of its own beside it. */
export function ContextMenuSubTrigger({ icon, className, children, ...rest }: RadixContext.ContextMenuSubTriggerProps & Pick<ItemExtras, "icon">) {
  return (
    <RadixContext.SubTrigger className={cn(itemCls, "data-[state=open]:bg-ink/7 data-[state=open]:text-ink", className)} {...rest}>
      <ItemBody icon={icon}>{children}</ItemBody>
      <ChevronRight className="ml-2" />
    </RadixContext.SubTrigger>
  );
}

export function ContextMenuSubContent({ className, collisionPadding = 12, ...rest }: RadixContext.ContextMenuSubContentProps) {
  return (
    <RadixContext.Portal>
      {/* Its first item stands beside the one that opened it. */}
      <RadixContext.SubContent sideOffset={4} alignOffset={-6} collisionPadding={collisionPadding} className={cn(contentCls, "max-h-(--radix-context-menu-content-available-height)", className)} {...rest} />
    </RadixContext.Portal>
  );
}

export function ContextMenuLabel({ className, ...rest }: RadixContext.ContextMenuLabelProps) {
  return <RadixContext.Label className={cn(labelCls, className)} {...rest} />;
}

export function ContextMenuSeparator({ className, ...rest }: RadixContext.ContextMenuSeparatorProps) {
  return <RadixContext.Separator className={cn(sepCls, className)} {...rest} />;
}
