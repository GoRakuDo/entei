/**
 * Shared rounded-hexagon avatar.
 * ---------------------------------------------------------------------------
 * The contour lives in one place — the geometry below, applied inline to this
 * span only (the `<img>` inside is clipped with it, and carries no `clip-path`
 * of its own) — so the Home timeline, the thread view, the composer and
 * the onboarding screens all show the exact same shape instead of each page
 * re-declaring the clipPath. `styles/global.css` only owns the box behaviour
 * (layout, object-fit, empty-box surface). Callers pick the size through their
 * own `className` (and optionally the corner rounding through `radius`).
 *
 * Two contour modes, because a corner radius is a PIXEL quantity:
 * - **Measured** (`ResizeObserver`, the normal case): `clipPathUnits="userSpaceOnUse"`
 *   with the path built from the real box size, so the rounding is uniform in px
 *   and a tall/narrow box cannot stretch the corners into an ellipse.
 * - **Unmeasured** (SSR, first paint, or a host without `ResizeObserver`): the
 *   normalized `objectBoundingBox` contour below, which is the shape this
 *   component shipped before measurement existed. It keeps the first frame from
 *   showing an unclipped square; the measured contour replaces it.
 *
 * Each instance owns its own `<clipPath>` id (`useId`), because the same page
 * renders many avatars at once and a duplicated document id would resolve every
 * `url(#…)` reference to whichever copy the browser happened to pick first.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

/**
 * `useLayoutEffect` on the client (so the first paint already carries the
 * measured contour instead of flashing the fallback for a frame) and
 * `useEffect` on the server (where a layout effect is a no-op with a warning).
 */
const useMeasureEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * The pre-measurement contour (`objectBoundingBox`, 0..1 of the box): a
 * pointy-top hexagon whose corners are rounded by quadratic joins. Kept
 * byte-identical to the shipped shape — tests pin it, and it is the fallback
 * frame of every avatar.
 */
export const HEX_AVATAR_FALLBACK_CLIP_PATH =
  'M0.661 0.0805L0.839 0.1695Q1 0.25 1 0.43L1 0.57Q1 0.75 0.839 0.8305L0.661 0.9195Q0.5 1 0.339 0.9195L0.161 0.8305Q0 0.75 0 0.57L0 0.43Q0 0.25 0.161 0.1695L0.339 0.0805Q0.5 0 0.661 0.0805Z';

/**
 * Automatic rounding, as the fraction of the box's SHORTER side that the
 * straight run stops short of each vertex ("cut", see `hexAvatarPath`).
 *
 * `0.18` is not a taste value: it is exactly the rounding of the shipped
 * `objectBoundingBox` contour above (its vertical edges keep 0.14 straight, its
 * diagonal edges 0.199), so the 36 px Home avatars keep their current shape to
 * the pixel while every other size gets the same *relative* rounding.
 */
export const HEX_AVATAR_AUTO_CUT_RATIO = 0.18;

/**
 * Ceiling for the automatic rounding, in px.
 *
 * Without it the ratio would keep growing with the box and the onboarding
 * avatar (120 × 134 px) would round by 21 px — the two cuts would eat almost
 * the whole edge and the hexagon would read as a circle. 10 px is roughly a
 * third of the 36 px Home avatar's cut (6.5 px) doubled: large enough to still
 * look deliberately rounded at 120 px, small enough to leave the straight runs
 * dominant. The global clamp in `hexAvatarPath` backs this up on elongated boxes.
 */
export const HEX_AVATAR_AUTO_CUT_MAX_PX = 10;

/** No corner may consume more than this share of the shortest edge. */
const MAX_CUT_SHARE_OF_EDGE = 0.4;

/** A box the contour is drawn in, in CSS px. */
export interface HexAvatarSize {
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

/**
 * The hexagon's six vertices inside a `size` box: pointy top and bottom, flat
 * left and right, i.e. the shape of the `objectBoundingBox` fallback above
 * scaled to px.
 */
function hexAvatarVertices({ width, height }: HexAvatarSize): Point[] {
  const halfWidth = width / 2;
  const quarterHeight = height / 4;
  return [
    { x: halfWidth, y: 0 },
    { x: width, y: quarterHeight },
    { x: width, y: height - quarterHeight },
    { x: halfWidth, y: height },
    { x: 0, y: height - quarterHeight },
    { x: 0, y: quarterHeight },
  ];
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** The shortest edge of the contour, in px. */
function shortestEdge(size: HexAvatarSize): number {
  const points = hexAvatarVertices(size);
  return points.reduce((shortest, point, index) => {
    const next = points[(index + 1) % points.length] as Point;
    return Math.min(shortest, distance(point, next));
  }, Number.POSITIVE_INFINITY);
}

/** `from` moved `length` px towards `to` (clamped to the segment). */
function towards(from: Point, to: Point, length: number): Point {
  const span = distance(from, to);
  if (span === 0) return { ...from };
  const step = Math.min(length, span) / span;
  return { x: from.x + (to.x - from.x) * step, y: from.y + (to.y - from.y) * step };
}

/** Path numbers: 3 decimals is sub-pixel at any avatar size, and keeps the `d` short. */
function coord(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/**
 * The corner rounding (in px) used for `size`.
 *
 * `radius` is the caller's explicit cut, kept as given (`hexAvatarPath` still
 * clamps it against the edge length, so a huge value cannot collapse the
 * straight runs into a circle). Without it the rounding follows the box:
 * `min(width, height) * 0.18`, capped at 10 px — the smaller side, because a
 * hexagon's corners are limited by its short dimension and the box may be an
 * arbitrary rectangle.
 */
export function resolveHexAvatarCut(
  size: HexAvatarSize,
  radius?: number,
): number {
  const shorterSide = Math.min(size.width, size.height);
  if (!(shorterSide > 0)) return 0;
  if (radius !== undefined && Number.isFinite(radius) && radius >= 0) {
    return radius;
  }
  return Math.min(shorterSide * HEX_AVATAR_AUTO_CUT_RATIO, HEX_AVATAR_AUTO_CUT_MAX_PX);
}

/**
 * The contour for `size` as an SVG path in CSS px (`userSpaceOnUse`).
 *
 * Every vertex is rounded by stopping `cut` px short of it along both adjacent
 * edges and joining the two stops with a quadratic whose control point is the
 * vertex itself. Two properties matter:
 * - the cut is a PIXEL length, so the rounding does not stretch with a
 *   non-square box (a 120 × 134 onboarding box rounds exactly like a 120 × 120
 *   one, instead of the vertical edges rounding twice as wide);
 * - the cut is clamped once, against 40 % of the SHORTEST edge of the contour,
 *   so even a very elongated box keeps a straight run on every edge (each edge
 *   loses at most 2 × 40 % of itself) instead of turning into a blob. A single
 *   global clamp, not a per-vertex one, keeps the rounding uniform — the point
 *   of the px-based contour — and makes the shape predictable to test.
 *
 * The commands are emitted in the same order as the shipped `objectBoundingBox`
 * contour (M on the edge leaving the top vertex, then `L`+`Q` per vertex, then
 * the top vertex again), so the 36 px case can be compared as a STRING and not
 * only as a set of points.
 */
export function hexAvatarPath(size: HexAvatarSize, cut: number): string {
  const vertices = hexAvatarVertices(size);
  const count = vertices.length;
  const requested = Number.isFinite(cut) && cut > 0 ? cut : 0;
  const safeCut = Math.min(requested, shortestEdge(size) * MAX_CUT_SHARE_OF_EDGE);
  const stop = (from: Point, to: Point): Point => towards(from, to, safeCut);
  const line = (point: Point): string => `L${coord(point.x)} ${coord(point.y)}`;
  const round = (vertex: Point, to: Point): string => {
    const leave = stop(vertex, to);
    return `Q${coord(vertex.x)} ${coord(vertex.y)} ${coord(leave.x)} ${coord(leave.y)}`;
  };

  const top = vertices[0] as Point;
  const second = vertices[1] as Point;
  const start = stop(top, second);
  const parts = [`M${coord(start.x)} ${coord(start.y)}`];

  for (let index = 1; index < count; index += 1) {
    const vertex = vertices[index] as Point;
    const previous = vertices[index - 1] as Point;
    const next = vertices[(index + 1) % count] as Point;
    parts.push(line(stop(vertex, previous)), round(vertex, next));
  }

  parts.push(
    line(stop(top, vertices[count - 1] as Point)),
    round(top, second),
    'Z',
  );
  return parts.join('');
}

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
  /**
   * Corner rounding in px, as the "cut": how far the straight run stops short
   * of each vertex (`hexAvatarPath`). Omit for the automatic, size-following
   * rounding (0.18 of the shorter side, capped at 10 px). Only takes effect
   * once the box has been measured; before that the fallback contour renders.
   *
   * NOTE: this is the escape hatch for a caller that needs a different rounding
   * from the automatic one. **No production caller uses it today** — every
   * avatar (Home timeline, thread view, composer, onboarding) runs on the
   * automatic rounding, and the onboarding box relies on the 10 px cap to stay
   * a hexagon at 120 × 134. It is pinned by tests only, so it is exercised and
   * kept honest, but treat it as an unused API rather than a live feature.
   */
  radius?: number;
}

export function HexAvatar({ src, alt = '', className, radius }: HexAvatarProps) {
  // `useId` yields `:r0:` style ids, whose colons are hostile inside a CSS
  // `url(#…)` fragment, so the id is stripped down to [A-Za-z0-9_-].
  const clipId = `entei-hex-clip-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const clipPath = `url(#${clipId})`;
  const classes = className ? `entei-hex-avatar ${className}` : 'entei-hex-avatar';
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState<HexAvatarSize | null>(null);

  useMeasureEffect(() => {
    const element = wrapperRef.current;
    if (element === null || typeof ResizeObserver === 'undefined') return;
    const apply = (width: number, height: number): void => {
      // An unmeasurable box (jsdom, a display:none ancestor) keeps the
      // fallback contour rather than collapsing to a zero-sized path.
      if (!(width > 0) || !(height > 0)) return;
      setSize((previous) =>
        previous !== null && previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    // Both reads use the BORDER box — `borderBoxSize` here and
    // `getBoundingClientRect()` below — so a border cannot make the contour
    // change size between the first read and the first observer tick. The
    // `contentRect` branch is the fallback for hosts that report no
    // `borderBoxSize` (older engines; jsdom in tests); on a borderless box it
    // is the same rectangle anyway, and every avatar in the app is borderless.
    const readBorderBox = (entry: ResizeObserverEntry): HexAvatarSize => {
      const borderBox = entry.borderBoxSize?.[0];
      return borderBox === undefined
        ? { width: entry.contentRect.width, height: entry.contentRect.height }
        : { width: borderBox.inlineSize, height: borderBox.blockSize };
    };
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry === undefined) return;
      const box = readBorderBox(entry);
      apply(box.width, box.height);
    });
    observer.observe(element);
    // The first observer callback lands a frame after mount; reading the box
    // once here avoids a visible re-shape of every avatar on load. It reads the
    // BORDER box, the same box `borderBoxSize` reports above, so a box with a
    // border does not render a different contour before and after the first
    // observer tick.
    const rect = element.getBoundingClientRect();
    apply(rect.width, rect.height);
    return () => observer.disconnect();
  }, []);

  const contour =
    size === null
      ? { units: 'objectBoundingBox', path: HEX_AVATAR_FALLBACK_CLIP_PATH }
      : { units: 'userSpaceOnUse', path: hexAvatarPath(size, resolveHexAvatarCut(size, radius)) };

  return (
    // The clip lives on the span ALONE: it already clips everything inside it,
    // so a second `clip-path` on the image would only be a second copy of the
    // same contour to keep in sync.
    <span ref={wrapperRef} className={classes} style={{ clipPath }}>
      <svg
        className="entei-hex-avatar-defs"
        width={0}
        height={0}
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <clipPath id={clipId} clipPathUnits={contour.units}>
            <path d={contour.path} />
          </clipPath>
        </defs>
      </svg>
      {src ? <img src={src} alt={alt} loading="lazy" decoding="async" /> : null}
    </span>
  );
}
