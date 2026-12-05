import * as React from 'react';
import { CheckIcon, MinusIcon } from 'lucide-react';
import * as CheckboxPrimitive from '@radix-ui/react-checkbox';

import { cn } from '@/lib/utils';

function Checkbox({
  className,
  ...props
}: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  const Icon = props.checked === 'indeterminate' ? MinusIcon : CheckIcon;

  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        'peer relative size-4 shrink-0 rounded-[4px] border border-input shadow-xs transition-shadow outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[state=checked]:border-[var(--entei-btn-color)] data-[state=checked]:bg-[var(--entei-btn-color)] data-[state=checked]:text-[var(--entei-status-locked)] dark:bg-input/30 dark:aria-invalid:ring-destructive/40 dark:data-[state=checked]:bg-[var(--entei-btn-color)] after:absolute after:-inset-3.5 after:content-[""]',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current transition-none"
      >
        <Icon className="size-3.5" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}

export { Checkbox };
