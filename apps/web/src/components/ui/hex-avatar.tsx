/**
 * Shared rounded-hexagon avatar.
 * ---------------------------------------------------------------------------
 * The contour lives in one place (`.entei-hex-avatar` in `styles/global.css`)
 * so the Home timeline, the thread view, the composer and the onboarding
 * screens all show the exact same shape instead of each page re-declaring the
 * clipPath. Callers only pick the box size through their own `className`.
 */
export const HEX_AVATAR_CLIP_PATH =
  'M0.661 0.0805L0.839 0.1695Q1 0.25 1 0.43L1 0.57Q1 0.75 0.839 0.8305L0.661 0.9195Q0.5 1 0.339 0.9195L0.161 0.8305Q0 0.75 0 0.57L0 0.43Q0 0.25 0.161 0.1695L0.339 0.0805Q0.5 0 0.661 0.0805Z';

interface HexAvatarProps {
  /** Image URL; empty / undefined renders the empty avatar box. */
  src?: string;
  alt?: string;
  /** Page-specific box size class (width/height only). */
  className?: string;
}

export function HexAvatar({ src, alt = '', className }: HexAvatarProps) {
  const classes = className ? `entei-hex-avatar ${className}` : 'entei-hex-avatar';
  return (
    <span className={classes}>
      <svg className="entei-hex-avatar-defs" aria-hidden="true" focusable="false">
        <defs>
          <clipPath id="entei-hex-clip" clipPathUnits="objectBoundingBox">
            <path d={HEX_AVATAR_CLIP_PATH} />
          </clipPath>
        </defs>
      </svg>
      {src ? <img src={src} alt={alt} loading="lazy" /> : null}
    </span>
  );
}
