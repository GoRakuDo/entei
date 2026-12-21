/**
 * Tests for the shared rounded-hexagon avatar (`ui/hex-avatar`).
 * ---------------------------------------------------------------------------
 * Two contracts are pinned here:
 *
 * 1. **Per-instance clip ids.** The clipPath id used to be a single
 *    document-wide constant, so a page with many avatars carried one duplicate
 *    id per instance. Each instance now owns its own id and every `url(#…)`
 *    points at it.
 * 2. **The contour geometry.** The rounding is a PIXEL length, so the shape is
 *    a function of the measured box (and of an explicit `radius`). The shipped
 *    36 px avatar must keep its exact shape, a large box must cap the rounding
 *    instead of turning into a circle, and a non-square box must round every
 *    corner by the same number of px.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render } from '@testing-library/react';
import {
  HEX_AVATAR_AUTO_CUT_MAX_PX,
  HEX_AVATAR_AUTO_CUT_RATIO,
  HEX_AVATAR_FALLBACK_CLIP_PATH,
  HexAvatar,
  hexAvatarPath,
  resolveHexAvatarCut,
  type HexAvatarSize,
} from '@/components/ui/hex-avatar';

afterEach(cleanup);

/** The `url(#id)` a layer actually carries (inline style, as written). */
function clipUrl(element: Element): string | undefined {
  // jsdom serialises the fragment as `url("#id")`, browsers as `url(#id)`.
  return /url\("?#([^)"]+)"?\)/.exec(element.getAttribute('style') ?? '')?.[1];
}

/** Every `x y` coordinate pair in a path, in draw order. */
function coords(path: string): Array<[number, number]> {
  return [...path.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((match) => [
    Number(match[1]),
    Number(match[2]),
  ]);
}

/** Path numbers rounded the way `hexAvatarPath` writes them (3 decimals). */
function round3(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/**
 * The fallback contour scaled to px and written in `hexAvatarPath`'s number
 * format, i.e. the shape shipped before measurement — as an ordered path.
 */
function shippedPathPx(size: HexAvatarSize): string {
  return HEX_AVATAR_FALLBACK_CLIP_PATH.replace(
    /(-?[\d.]+) (-?[\d.]+)/g,
    (_match, x: string, y: string) =>
      `${round3(Number(x) * size.width)} ${round3(Number(y) * size.height)}`,
  );
}

/** The six vertices of a `size` box, in draw order. */
function vertices({ width, height }: HexAvatarSize): Array<[number, number]> {
  return [
    [width / 2, 0],
    [width, height / 4],
    [width, (height * 3) / 4],
    [width / 2, height],
    [0, (height * 3) / 4],
    [0, height / 4],
  ];
}

function distance(a: [number, number], b: [number, number]): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** The one observer entry field the component reads (border box preferred). */
interface StubEntry {
  contentRect: HexAvatarSize;
  borderBoxSize?: Array<{ inlineSize: number; blockSize: number }>;
}

/**
 * Replace `ResizeObserver` with one whose callback the test fires by hand, so
 * the measured contour can be exercised in jsdom (which reports a 0 × 0 box).
 * Entries are handed over as given, so both the `borderBoxSize` path and the
 * `contentRect` fallback can be driven.
 */
function stubResizeObserver(): {
  report: (entry: StubEntry) => void;
  restore: () => void;
} {
  const globals = globalThis as unknown as Record<string, unknown>;
  const original = globals.ResizeObserver;
  const callbacks: Array<(entries: StubEntry[]) => void> = [];
  globals.ResizeObserver = class {
    constructor(callback: (entries: StubEntry[]) => void) {
      callbacks.push(callback);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return {
    report: (entry) => {
      act(() => {
        for (const callback of callbacks) callback([entry]);
      });
    },
    restore: () => {
      globals.ResizeObserver = original;
    },
  };
}

describe('HexAvatar', () => {
  it('clips once, on the wrapper, and gives each instance its own clipPath', () => {
    const { container } = render(
      <>
        <HexAvatar src="/avatars/1.webp" alt="a" className="entei-timeline-avatar" />
        <HexAvatar src="/avatars/2.webp" alt="b" />
      </>,
    );

    const clipIds = [...container.querySelectorAll('clipPath')].map((clip) =>
      clip.getAttribute('id'),
    );
    expect(clipIds).toHaveLength(2);
    expect(clipIds[0]).not.toBe(clipIds[1]);

    const wrappers = [...container.querySelectorAll('span.entei-hex-avatar')];
    expect(wrappers).toHaveLength(2);
    wrappers.forEach((wrapper, index) => {
      expect(clipUrl(wrapper)).toBe(clipIds[index]!);
      const image = wrapper.querySelector('img');
      expect(image).not.toBeNull();
      // The wrapper already clips everything inside it: the image must NOT
      // carry a second copy of the contour.
      expect(clipUrl(image!)).toBeUndefined();
    });
  });

  it('renders the fallback contour before the box has been measured', () => {
    // jsdom reports a 0 × 0 box, so this is also the SSR / first-paint frame.
    const { container } = render(<HexAvatar />);
    const clip = container.querySelector('clipPath');
    expect(clip?.getAttribute('clipPathUnits')).toBe('objectBoundingBox');
    const shape = clip?.querySelector('path')?.getAttribute('d') ?? '';
    expect(shape).toBe(HEX_AVATAR_FALLBACK_CLIP_PATH);
    // Smooth rounded corners: the contour uses quadratic joins, not sharp vertices.
    expect(shape).toContain('Q');
  });

  it('switches to the measured contour once the box has a size (contentRect fallback)', () => {
    const stub = stubResizeObserver();
    try {
      const { container } = render(<HexAvatar className="entei-onboarding-hex" />);
      stub.report({ contentRect: { width: 120, height: 134 } });

      const clip = container.querySelector('clipPath');
      expect(clip?.getAttribute('clipPathUnits')).toBe('userSpaceOnUse');
      const size = { width: 120, height: 134 };
      expect(clip?.querySelector('path')?.getAttribute('d')).toBe(
        hexAvatarPath(size, resolveHexAvatarCut(size)),
      );
    } finally {
      stub.restore();
    }
  });

  it('measures the border box, so a border cannot shrink the contour', () => {
    const stub = stubResizeObserver();
    try {
      const { container } = render(<HexAvatar className="entei-onboarding-hex" />);
      // A 5 px border: the border box is 10 px larger than the content box in
      // each axis, and the border box is what the clip has to cover (it is also
      // what the first, synchronous `getBoundingClientRect()` read returns).
      stub.report({
        contentRect: { width: 120, height: 134 },
        borderBoxSize: [{ inlineSize: 130, blockSize: 144 }],
      });

      const borderBox = { width: 130, height: 144 };
      expect(container.querySelector('path')?.getAttribute('d')).toBe(
        hexAvatarPath(borderBox, resolveHexAvatarCut(borderBox)),
      );
      const contentBox = { width: 120, height: 134 };
      expect(container.querySelector('path')?.getAttribute('d')).not.toBe(
        hexAvatarPath(contentBox, resolveHexAvatarCut(contentBox)),
      );
    } finally {
      stub.restore();
    }
  });

  it('applies an explicit radius in px', () => {
    const stub = stubResizeObserver();
    try {
      const size = { width: 120, height: 134 };
      const { container } = render(<HexAvatar radius={3} />);
      stub.report({ contentRect: size });
      const withRadius = container.querySelector('path')?.getAttribute('d');
      expect(withRadius).toBe(hexAvatarPath(size, 3));
      expect(withRadius).not.toBe(hexAvatarPath(size, resolveHexAvatarCut(size)));
    } finally {
      stub.restore();
    }
  });

  it('renders the clipped empty box when there is no src', () => {
    const { container } = render(<HexAvatar className="entei-timeline-avatar" />);
    expect(container.querySelector('img')).toBeNull();

    const wrapper = container.querySelector('span.entei-hex-avatar');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.classList.contains('entei-timeline-avatar')).toBe(true);
    const id = clipUrl(wrapper!);
    expect(id).toBeTruthy();
    expect(container.querySelector(`#${id}`)).not.toBeNull();
  });

  it('defaults alt to the empty (decorative) string and keeps a given alt', () => {
    const { container } = render(
      <>
        <HexAvatar src="/avatars/1.webp" />
        <HexAvatar src="/avatars/2.webp" alt="Kitsune" />
      </>,
    );
    const images = [...container.querySelectorAll('img')];
    expect(images[0]!.getAttribute('alt')).toBe('');
    expect(images[1]!.getAttribute('alt')).toBe('Kitsune');
  });
});

describe('hex-avatar geometry', () => {
  const home: HexAvatarSize = { width: 36, height: 36 };

  it('keeps the 36 px Home avatar pixel-identical to the shipped contour', () => {
    const cut = resolveHexAvatarCut(home);
    // 0.18 × 36: the rounding of the shipped contour (it keeps 0.14 of the
    // vertical edges straight), so nothing about the Home feed moves.
    expect(cut).toBeCloseTo(6.48, 6);

    // Ordered, command-by-command comparison: a reordered `L`/`Q` (same point
    // set, different outline) or any coordinate drift fails here, which a
    // set-of-points check could not see.
    expect(hexAvatarPath(home, cut)).toBe(shippedPathPx(home));
  });

  it('caps the automatic rounding on a large box instead of following the ratio', () => {
    const onboarding: HexAvatarSize = { width: 120, height: 134 };
    expect(resolveHexAvatarCut(onboarding)).toBe(HEX_AVATAR_AUTO_CUT_MAX_PX);
    // The uncapped ratio would round by ~21 px here — a circle, not a hexagon.
    expect(Math.min(120, 134) * HEX_AVATAR_AUTO_CUT_RATIO).toBeGreaterThan(
      HEX_AVATAR_AUTO_CUT_MAX_PX,
    );
    // Below the cap the ratio still applies (the Home avatar's size and up).
    expect(resolveHexAvatarCut({ width: 48, height: 48 })).toBeCloseTo(
      48 * HEX_AVATAR_AUTO_CUT_RATIO,
      6,
    );
  });

  it('takes an explicit radius over the automatic one', () => {
    expect(resolveHexAvatarCut({ width: 120, height: 134 }, 3)).toBe(3);
    expect(resolveHexAvatarCut({ width: 120, height: 134 }, 0)).toBe(0);
    // A non-finite or negative radius falls back to the automatic rounding.
    expect(resolveHexAvatarCut({ width: 120, height: 134 }, Number.NaN)).toBe(
      HEX_AVATAR_AUTO_CUT_MAX_PX,
    );
    expect(resolveHexAvatarCut({ width: 120, height: 134 }, -4)).toBe(
      HEX_AVATAR_AUTO_CUT_MAX_PX,
    );
  });

  it('changes the contour when the radius changes', () => {
    const auto = hexAvatarPath(home, resolveHexAvatarCut(home));
    const sharper = hexAvatarPath(home, resolveHexAvatarCut(home, 2));
    const rounder = hexAvatarPath(home, resolveHexAvatarCut(home, 5));
    expect(sharper).not.toBe(auto);
    expect(rounder).not.toBe(auto);
    expect(sharper).not.toBe(rounder);
    // A bigger radius starts the corner further from the vertex, so the first
    // stop sits closer to the far end of the edge (the straight run shortens).
    expect(coords(rounder)[0]![0]).toBeGreaterThan(coords(sharper)[0]![0]);
  });

  it('keeps the rounding uniform in px on a non-square box', () => {
    // A wide box: the vertical edges are 50 px and the diagonal ones 152 px.
    // A ratio-based contour would stretch the corners with the aspect ratio.
    const wide: HexAvatarSize = { width: 300, height: 100 };
    const cut = resolveHexAvatarCut(wide);
    expect(cut).toBe(HEX_AVATAR_AUTO_CUT_MAX_PX);

    const points = coords(hexAvatarPath(wide, cut));
    // The path starts and ends on the same top stop, so de-duplicate first.
    const unique = [
      ...new Map(points.map((point) => [point.join(','), point])).values(),
    ];
    for (const vertex of vertices(wide)) {
      const stops = unique.filter((point) => {
        const span = distance(point, vertex);
        return span > 0.001 && span < cut * 1.5;
      });
      expect(stops).toHaveLength(2);
      for (const stop of stops) expect(distance(stop, vertex)).toBeCloseTo(cut, 1);
    }
  });

  it('clamps the cut so a straight run always survives', () => {
    // 40 % of the 18 px vertical edge of a 36 px box = 7.2 px, whatever the
    // caller asks for: two corners can never meet in the middle of an edge.
    const clamped = hexAvatarPath(home, 7.2);
    expect(hexAvatarPath(home, 100)).toBe(clamped);
    expect(hexAvatarPath(home, 1_000)).toBe(clamped);
    // Every contour stays inside its own box.
    for (const [x, y] of coords(clamped)) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(home.width);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(home.height);
    }
  });

  it('draws the same box-covering hexagon as the fallback, just in px', () => {
    const square: HexAvatarSize = { width: 100, height: 100 };
    const shape = hexAvatarPath(square, resolveHexAvatarCut(square));
    const corners = coords(shape);
    for (const [x, y] of corners) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(100);
      expect(y).toBeLessThanOrEqual(100);
    }
    // Pointy top and bottom, flat left and right (the fallback's own layout).
    expect(shape.startsWith('M')).toBe(true);
    expect(shape.endsWith('Z')).toBe(true);
  });
});
