/**
 * Tests for the shared rounded-hexagon avatar (`ui/hex-avatar`).
 * ---------------------------------------------------------------------------
 * The clipPath id used to be a single document-wide constant, so a page with
 * many avatars carried one duplicate id per instance. These tests pin the
 * per-instance contract: unique ids, and every `url(#…)` pointing at its own.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import { HexAvatar } from '@/components/ui/hex-avatar';

afterEach(cleanup);

/** The `url(#id)` a layer actually carries (inline style, as written). */
function clipUrl(element: Element): string | undefined {
  // jsdom serialises the fragment as `url("#id")`, browsers as `url(#id)`.
  return /url\("?#([^)"]+)"?\)/.exec(element.getAttribute('style') ?? '')?.[1];
}

describe('HexAvatar', () => {
  it('gives each instance its own clipPath and points both layers at it', () => {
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
      expect(clipUrl(image!)).toBe(clipIds[index]!);
    });
  });

  it('keeps the objectBoundingBox contour with its rounded joins', () => {
    const { container } = render(<HexAvatar />);
    const clip = container.querySelector('clipPath');
    expect(clip?.getAttribute('clipPathUnits')).toBe('objectBoundingBox');
    const shape = clip?.querySelector('path')?.getAttribute('d') ?? '';
    expect(shape.startsWith('M0.661 0.0805')).toBe(true);
    expect(shape.endsWith('Z')).toBe(true);
    // Smooth rounded corners: the contour uses quadratic joins, not sharp vertices.
    expect(shape).toContain('Q');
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
