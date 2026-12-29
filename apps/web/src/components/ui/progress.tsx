/**
 * shadcn/ui (Base) Progress — ProgressLabel / ProgressValue layout, self-contained.
 * ---------------------------------------------------------------------------
 * Follows the shadcn Base composition (`<Progress value={56}>` +
 * `ProgressLabel` + `ProgressValue`) without pulling in a primitive package:
 * the track and indicator are plain elements and the value reaches the label
 * row through context. Styled with Entei theme utilities (tokens only) from
 * `settings-shared.css`; the pale foreground fill matches the onboarding
 * mock-up on the flowing dark field.
 */
import * as React from 'react';

import { cn } from '@/lib/utils';

interface ProgressContextValue {
  value: number;
}

const ProgressContext = React.createContext<ProgressContextValue | null>(null);

function useProgressValue(fallback?: number): number {
  const context = React.useContext(ProgressContext);
  if (context !== null) return context.value;
  return fallback === undefined ? 0 : fallback;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

interface ProgressProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  /** 0–100; values outside the range are clamped. */
  value?: number;
  /** Accessible name for the bar (screen readers announce it with the value). */
  label?: string;
  children?: React.ReactNode;
}

function Progress({ value = 0, label, className, children, ...props }: ProgressProps) {
  const clamped = clampPercent(value);
  const rounded = Math.round(clamped);
  return (
    <ProgressContext.Provider value={{ value: clamped }}>
      <div
        data-slot="progress"
        className={cn(
          'grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2',
          className,
        )}
        {...props}
      >
        {children}
        <div
          data-slot="progress-track"
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={rounded}
          aria-valuetext={`${rounded}%`}
          className="col-span-full h-1 w-full overflow-hidden rounded-full bg-foreground/15"
        >
          <div
            data-slot="progress-indicator"
            className="h-full rounded-full bg-foreground transition-[width] duration-300 ease-out"
            style={{ width: `${clamped}%` }}
          />
        </div>
      </div>
    </ProgressContext.Provider>
  );
}

function ProgressLabel({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="progress-label"
      className={cn('truncate text-left text-sm font-medium text-foreground', className)}
      {...props}
    />
  );
}

interface ProgressValueProps extends React.ComponentProps<'span'> {
  /** Override the displayed value (defaults to the Progress value as `N%`). */
  value?: number;
}

function ProgressValue({ value, className, children, ...props }: ProgressValueProps) {
  const current = useProgressValue(value);
  const rounded = Math.round(clampPercent(current));
  return (
    <span
      data-slot="progress-value"
      className={cn(
        'col-start-2 justify-self-end text-sm tabular-nums text-muted-foreground',
        className,
      )}
      {...props}
    >
      {children ?? `${rounded}%`}
    </span>
  );
}

export { Progress, ProgressLabel, ProgressValue };
