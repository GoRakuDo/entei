/**
 * Shared rounded-hexagon avatar.
 * ---------------------------------------------------------------------------
 * The contour lives in one place — the `d` below, applied inline to this span
 * and its image — so the Home timeline, the thread view, the composer and the
 * onboarding screens all show the exact same shape instead of each page
 * re-declaring the clipPath. `styles/global.css` only owns the box behaviour
 * (layout, object-fit, empty-box surface). Callers pick the size through their
 * own `className`.
 *
 * Each instance owns its own `<clipPath>` id (`useId`), because the same page
 * renders many avatars at once and a duplicated document id would resolve every
 * `url(#…)` reference to whichever copy the browser happened to pick first.
 */
import { useId } from 'react';

const HEX_AVATAR_CLIP_PATH =
  'M0.661 0.0805L0.839 0.1695Q1 0.25 1 0.43L1 0.57Q1 0.75 0.839 0.8305L0.661 0.9195Q0.5 1 0.339 0.9195L0.161 0.8305Q0 0.75 0 0.57L0 0.43Q0 0.25 0.161 0.1695L0.339 0.0805Q0.5 0 0.661 0.0805Z';

interface HexAvatarProps {
  /** Image URL; empty / undefined renders the empty avatar box. */
  src?: string;
  /**
   * Alt contract: the default `''` is for decorative images (the author name is
   * already next to the avatar). Pass an explicit `alt` whenever the image
   * itself carries meaning that is not repeated in text.
   */
  alt?: string;
  /** Page-specific box size class (width/height only). */
  className?: string;
}

export function HexAvatar({ src, alt = '', className }: HexAvatarProps) {
  // `useId` yields `:r0:` style ids, whose colons are hostile inside a CSS
  // `url(#…)` fragment, so the id is stripped down to [A-Za-z0-9_-].
  const clipId = `entei-hex-clip-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const clipPath = `url(#${clipId})`;
  const classes = className ? `entei-hex-avatar ${className}` : 'entei-hex-avatar';
  return (
    <span className={classes} style={{ clipPath }}>
      <svg
        className="entei-hex-avatar-defs"
        width={0}
        height={0}
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <clipPath id={clipId} clipPathUnits="objectBoundingBox">
            <path d={HEX_AVATAR_CLIP_PATH} />
          </clipPath>
        </defs>
      </svg>
      {src ? <img src={src} alt={alt} loading="lazy" decoding="async" style={{ clipPath }} /> : null}
    </span>
  );
}
