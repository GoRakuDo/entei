/**
 * Dialog — shadcn-style wrapper around @radix-ui/react-dialog.
 * ---------------------------------------------------------------------------
 * Provides accessible focus trap, aria-modal, Escape, and return-focus behavior.
 * Scoped styling via Entei tokens — no Tailwind utility dependency.
 * --------------------------------------------------------------------------- */

import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';

const Dialog = DialogPrimitive.Root;
const DialogTrigger = DialogPrimitive.Trigger;
const DialogPortal = DialogPrimitive.Portal;
const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={`entei-dialog-overlay ${className ?? ''}`}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    closeLabel?: string;
    overlayClassName?: string;
    /**
     * Omits the top-right X close button.
     * DESIGN.md 8.8: a dialog that already renders a Cancel action must not
     * duplicate the affordance with an X in the corner.
     */
    hideClose?: boolean;
    /**
     * Renders the close control as a visible text pill inside a close dock
     * instead of the corner × icon. The dock is `display: contents` on
     * desktop (the pill keeps the corner position) and becomes a bottom
     * gradient band on mobile — see `.entei-dialog-close-dock` in player.css
     * and the mobile `.entei-player-settings-dialog` rules in settings.css.
     */
    showCloseLabel?: boolean;
  }
>(
  (
    {
      className,
      children,
      closeLabel = 'Close',
      overlayClassName,
      hideClose = false,
      showCloseLabel = false,
      onClick,
      ...props
    },
    ref,
  ) => (
    <DialogPortal>
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Content
        ref={ref}
        className={`entei-dialog-content ${className ?? ''}`}
        onClick={(e: React.MouseEvent<HTMLDivElement>) => {
          e.stopPropagation();
          onClick?.(e);
        }}
        {...props}
      >
        {children}
        {hideClose ? null : showCloseLabel ? (
          <div className="entei-dialog-close-dock">
            <DialogPrimitive.Close className="entei-dialog-close entei-dialog-close--labelled">
              <span>{closeLabel}</span>
            </DialogPrimitive.Close>
          </div>
        ) : (
          <DialogPrimitive.Close className="entei-dialog-close">
            <X size={16} />
            <span className="entei-sr-only">{closeLabel}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  ),
);
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={`entei-dialog-header ${className ?? ''}`} {...props} />
);
DialogHeader.displayName = 'DialogHeader';

const DialogTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={`entei-dialog-title ${className ?? ''}`}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={`entei-dialog-description ${className ?? ''}`}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={`entei-dialog-footer ${className ?? ''}`} {...props} />
);
DialogFooter.displayName = 'DialogFooter';

export {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  DialogClose,
};
