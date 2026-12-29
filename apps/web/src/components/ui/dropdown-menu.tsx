/**
 * shadcn/ui (Base) DropdownMenu around `@radix-ui/react-dropdown-menu`.
 * ---------------------------------------------------------------------------
 * Self-contained, Entei-token styling (OKLCH only — no hex/rgb/named colors):
 * the surface is `bg-surface`, the hover/focus/highlight wash is
 * `--entei-btn-color` with the gold `--entei-status-locked` accent used by
 * every other Entei menu, and the destructive item stays on the existing
 * `--entei-danger-text` token. Radius comes from the Tailwind radius tokens
 * mapped to `--entei-radius-*` in `settings-shared.css`.
 *
 * Keyboard support (open/close/roving focus/typeahead/Escape) is Radix's; the
 * components here only add `data-slot` hooks and the shared Entei styling.
 */

'use client';

import * as React from 'react';
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import { CheckIcon, ChevronRightIcon, CircleIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

function DropdownMenu({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  return <DropdownMenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  return (
    <DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
  );
}

function DropdownMenuTrigger({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  return (
    <DropdownMenuPrimitive.Trigger
      data-slot="dropdown-menu-trigger"
      {...props}
    />
  );
}

function DropdownMenuContent({
  className,
  align = 'end',
  sideOffset = 6,
  collisionPadding = 12,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        data-slot="dropdown-menu-content"
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          'z-[205] min-w-[8rem] max-h-(--radix-dropdown-menu-content-available-height) origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border border-[oklch(100%_0_0deg/0.12)] bg-surface p-1 text-[var(--entei-text-secondary)] shadow-[0_10px_25px_oklch(0%_0_0deg/0.5)]',
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

function DropdownMenuGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return (
    <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
  );
}

function DropdownMenuItem({
  className,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  /** `destructive` paints the item (and its highlighted state) with the danger token. */
  variant?: 'default' | 'destructive';
}) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-variant={variant}
      className={cn(
        // Menu-item glyphs carry their own size (e.g. `<Trash2 size={14} />` or an
        // explicit `size-*` class). No `[&_svg:not([class*='size-'])]` fallback: a
        // class-name substring match is brittle and would also out-rank a glyph's
        // own `size-*` utility through descendant specificity.
        "relative flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-[var(--entei-text-secondary)] outline-hidden select-none hover:bg-[var(--entei-btn-color)] hover:text-[var(--entei-status-locked)] focus:bg-[var(--entei-btn-color)] focus:text-[var(--entei-status-locked)] data-[highlighted]:bg-[var(--entei-btn-color)] data-[highlighted]:text-[var(--entei-status-locked)] data-[variant='destructive']:text-[var(--entei-danger-text)] data-[variant='destructive']:hover:text-[var(--entei-danger-text)] data-[variant='destructive']:focus:text-[var(--entei-danger-text)] data-[variant='destructive']:data-[highlighted]:text-[var(--entei-danger-text)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuLabel({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      className={cn('px-2 py-1.5 text-xs text-[var(--entei-text-muted)]', className)}
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn('my-1 h-px bg-border', className)}
      {...props}
    />
  );
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        'ml-auto text-xs tracking-widest text-[var(--entei-text-muted)]',
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      checked={checked}
      className={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm text-[var(--entei-text-secondary)] outline-hidden select-none hover:bg-[var(--entei-btn-color)] hover:text-[var(--entei-status-locked)] focus:bg-[var(--entei-btn-color)] focus:text-[var(--entei-status-locked)] data-[highlighted]:bg-[var(--entei-btn-color)] data-[highlighted]:text-[var(--entei-status-locked)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
      {...props}
    >
      <span
        data-slot="dropdown-menu-checkbox-item-indicator"
        className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center"
      >
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon className="size-3.5" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return (
    <DropdownMenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  );
}

function DropdownMenuRadioItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm text-[var(--entei-text-secondary)] outline-hidden select-none hover:bg-[var(--entei-btn-color)] hover:text-[var(--entei-status-locked)] focus:bg-[var(--entei-btn-color)] focus:text-[var(--entei-status-locked)] data-[highlighted]:bg-[var(--entei-btn-color)] data-[highlighted]:text-[var(--entei-status-locked)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
      {...props}
    >
      <span
        data-slot="dropdown-menu-radio-item-indicator"
        className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center"
      >
        <DropdownMenuPrimitive.ItemIndicator>
          <CircleIcon className="size-2 fill-current" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  );
}

function DropdownMenuSub({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger>) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      className={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-[var(--entei-text-secondary)] outline-hidden select-none hover:bg-[var(--entei-btn-color)] hover:text-[var(--entei-status-locked)] focus:bg-[var(--entei-btn-color)] focus:text-[var(--entei-status-locked)] data-[highlighted]:bg-[var(--entei-btn-color)] data-[highlighted]:text-[var(--entei-status-locked)] data-[state=open]:bg-[var(--entei-btn-color)] data-[state=open]:text-[var(--entei-status-locked)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto size-3.5" />
    </DropdownMenuPrimitive.SubTrigger>
  );
}

function DropdownMenuSubContent({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return (
    <DropdownMenuPrimitive.SubContent
      data-slot="dropdown-menu-sub-content"
      className={cn(
        'z-[205] min-w-[8rem] origin-(--radix-dropdown-menu-content-transform-origin) overflow-hidden rounded-md border border-[oklch(100%_0_0deg/0.12)] bg-surface p-1 text-[var(--entei-text-secondary)] shadow-[0_10px_25px_oklch(0%_0_0deg/0.5)]',
        className,
      )}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
