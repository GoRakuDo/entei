/**
 * shadcn/ui Popover — adapted for Entei Player.
 * Uses Entei OKLCH tokens via CSS variables defined in player.css.
 *
 * Note (touch close): the non-modal popover does NOT need the touch
 * ghost-click guard that `select.tsx` uses. Radix closes a non-modal popover
 * with `deferPointerDownOutside: true`, meaning it waits for the trailing
 * `click` of the outside gesture before dismissing, and its
 * `onInteractOutside` already `preventDefault()`s a tap on the trigger itself.
 * So a re-tap on the trigger closes cleanly (no "open, open, open" loop) and
 * suppressing that click here would actually BREAK the close. See
 * `dismiss-touch-guard.ts` for the mechanism the Select path needs.
 */
import * as React from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { cn } from '@/lib/utils';

const Popover = PopoverPrimitive.Root;
const PopoverTrigger = PopoverPrimitive.Trigger;
const PopoverAnchor = PopoverPrimitive.Anchor;

const PopoverContent = React.forwardRef<
  React.ComponentRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = 'center', sideOffset = 8, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn('entei-popover-content z-50', className)}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
