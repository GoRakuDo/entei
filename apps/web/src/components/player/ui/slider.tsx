/**
 * shadcn/ui Slider — adapted for Entei Player.
 * Uses Entei OKLCH tokens via CSS variables defined in player.css.
 */
import * as React from 'react';
import * as SliderPrimitive from '@radix-ui/react-slider';

import { cn } from '@/lib/utils';

export interface SliderProps
  extends React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root> {
  /**
   * Optional 0–100 percentage of already-buffered media, drawn as a muted
   * bar behind the played range (YouTube-style). Omit to render nothing.
   */
  bufferPercent?: number;
  /**
   * Human-readable value for assistive tech (`aria-valuetext` on the thumb).
   * Radix only exposes the numeric value there, and a bare number is not
   * meaningful for every slider ("1.05x" for a rate, "Condensed" for a play
   * mode), so callers pass the spoken form.
   */
  ariaValueText?: string;
}

const Slider = React.forwardRef<
  React.ComponentRef<typeof SliderPrimitive.Root>,
  SliderProps
>(({ className, value, defaultValue, bufferPercent, ariaValueText, 'aria-label': ariaLabel, ...props }, ref) => {
  // Derive thumb count: controlled value → defaultValue → fallback 1
  const thumbCount = Array.isArray(value)
    ? value.length
    : Array.isArray(defaultValue)
      ? defaultValue.length
      : 1;

  return (
    <SliderPrimitive.Root
      ref={ref}
      className={cn(
        'relative flex w-full touch-none select-none items-center',
        className,
      )}
      value={value}
      defaultValue={defaultValue}
      {...props}
    >
      {/* data-entei-slider-track: stable handle so PlayerControls can measure
          the real track box for click-to-seek instead of the padded wrapper. */}
      <SliderPrimitive.Track
        data-entei-slider-track=""
        className="relative h-2 w-full grow overflow-hidden rounded-full bg-surface"
      >
        {/* Buffered range sits behind the played range (DOM order = paint order). */}
        {bufferPercent !== undefined && bufferPercent > 0 && (
          <span
            className="entei-slider-buffer"
            style={{ width: `${Math.min(100, bufferPercent)}%` }}
            aria-hidden="true"
          />
        )}
        <SliderPrimitive.Range
          data-slot="slider-range"
          className="absolute h-full bg-primary"
        />
      </SliderPrimitive.Track>
      {Array.from({ length: thumbCount }, (_, i) => (
        <SliderPrimitive.Thumb
          key={i}
          // `role="slider"` lives on the thumb, so the accessible name and the
          // spoken value belong there — a label on the Root span is ignored by
          // assistive tech.
          aria-label={ariaLabel}
          aria-valuetext={ariaValueText}
          className="block h-5 w-5 rounded-full border-2 border-primary bg-background transition-colors focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
          onKeyDown={(event) => {
            // Alt+ArrowLeft / Alt+ArrowRight are browser history navigation.
            // Radix's Root keydown would treat them as Arrow steps and call
            // preventDefault(), swallowing the navigation — stop the synthetic
            // bubble here (and deliberately do NOT preventDefault) so the
            // platform back/forward default runs untouched.
            if (
              event.altKey &&
              (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
            ) {
              event.stopPropagation();
            }
          }}
        />
      ))}
    </SliderPrimitive.Root>
  );
});
Slider.displayName = SliderPrimitive.Root.displayName;

export { Slider };
