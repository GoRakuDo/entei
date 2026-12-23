/**
 * Tests for shared avatars (docs §10.7 ③).
 * ---------------------------------------------------------------------------
 * No node, no database and no real canvas: the rules are called directly and
 * the two platform halves are stubbed (a fake `document`/`createImageBitmap`
 * for the encode ladder, an injected sink for the object URLs). What matters:
 * - the 64 KiB cap is inclusive on the byte and exclusive one byte over,
 * - the encode ladder steps DOWN (edge, then quality) until it fits, and
 *   reports "not shared" when nothing fits,
 * - an undecodable or oversized received avatar yields no URL at all
 *   (fail-closed) instead of a broken image,
 * - a repeated read of the same version reuses the URL, and a newer version
 *   revokes the old one — one `blob:` URL per author, never per render.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  FREENET_AVATAR_ATTEMPTS,
  FREENET_AVATAR_MAX_EDGE,
  FREENET_AVATAR_MIME,
  FreenetAvatarUrls,
  applyCachedAvatars,
  avatarDataUrl,
  base64ToBytes,
  bytesToBase64,
  decodeSharedAvatar,
  fitAvatarToBudget,
  resolvePostAvatar,
  shareLocalAvatar,
  sharedAvatarForPublish,
  type AvatarAttempt,
  type AvatarUrlSink,
  type CachedAvatarRow,
} from '@/features/timeline/freenet-avatar';
import { FREENET_MAX_AVATAR_BYTES } from '@/features/timeline/freenet-limits';

/** Base64 of `size` bytes (content is irrelevant; only the length matters). */
function base64OfSize(size: number): string {
  return bytesToBase64(new Uint8Array(size));
}

/** A sink that records every URL it handed out and every one it took back. */
function recordingSink(): AvatarUrlSink & {
  created: Blob[];
  revoked: string[];
} {
  const created: Blob[] = [];
  const revoked: string[] = [];
  let next = 0;
  return {
    created,
    revoked,
    createUrl: (blob) => {
      created.push(blob);
      next += 1;
      return `blob:entei/${next}`;
    },
    revokeUrl: (url) => {
      revoked.push(url);
    },
  };
}

describe('base64 helpers', () => {
  it('round-trips arbitrary bytes', () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 254, 255]);
    expect([...base64ToBytes(bytesToBase64(bytes))!]).toEqual([...bytes]);
  });

  it('refuses a string that is not base64', () => {
    expect(base64ToBytes('not base64!!')).toBeNull();
    expect(base64ToBytes('')).toBeNull();
    // Wrong length for a base64 quartet.
    expect(base64ToBytes('TWF')).toBeNull();
  });

  it('builds the data URL form the profile store uses', () => {
    expect(avatarDataUrl('image/webp', 'TWFu')).toBe('data:image/webp;base64,TWFu');
  });
});

describe('decodeSharedAvatar (the 64 KiB cap)', () => {
  it('accepts exactly 64 KiB and refuses one byte more', () => {
    expect(FREENET_MAX_AVATAR_BYTES).toBe(64 * 1024);
    const exact = decodeSharedAvatar(base64OfSize(64 * 1024), 'image/webp');
    expect(exact).not.toBeNull();
    expect(exact?.bytes.length).toBe(64 * 1024);
    expect(decodeSharedAvatar(base64OfSize(64 * 1024 + 1), 'image/webp')).toBeNull();
  });

  it('refuses a non-image MIME, an empty payload and a broken base64', () => {
    expect(decodeSharedAvatar(base64OfSize(16), 'text/html')).toBeNull();
    expect(decodeSharedAvatar('', 'image/webp')).toBeNull();
    expect(decodeSharedAvatar('TWF', 'image/webp')).toBeNull();
    expect(decodeSharedAvatar(null, 'image/webp')).toBeNull();
    expect(decodeSharedAvatar(base64OfSize(16), null)).toBeNull();
  });

  it('refuses an image type outside the raster allowlist', () => {
    // `image/svg+xml` is a scriptable document, not a picture: it must never
    // reach an `<img>` tag through the shared-avatar path.
    expect(decodeSharedAvatar(base64OfSize(16), 'image/svg+xml')).toBeNull();
    expect(decodeSharedAvatar(base64OfSize(16), 'image/gif')).toBeNull();
    expect(decodeSharedAvatar(base64OfSize(16), 'image/png')).not.toBeNull();
    expect(decodeSharedAvatar(base64OfSize(16), 'image/jpeg')).not.toBeNull();
  });

  it('normalizes the MIME it accepts', () => {
    expect(decodeSharedAvatar(base64OfSize(16), ' Image/WebP ')).toEqual({
      bytes: new Uint8Array(16),
      mime: 'image/webp',
    });
  });
});

describe('fitAvatarToBudget (the encode ladder)', () => {
  it('keeps the FIRST rung that fits, at the boundary byte', async () => {
    const seen: AvatarAttempt[] = [];
    const fitted = await fitAvatarToBudget((attempt) => {
      seen.push(attempt);
      return Promise.resolve(new Uint8Array(64 * 1024));
    });
    expect(fitted?.edge).toBe(FREENET_AVATAR_ATTEMPTS[0]?.maxEdge);
    expect(fitted?.mime).toBe(FREENET_AVATAR_MIME);
    expect(fitted?.bytes.length).toBe(64 * 1024);
    // Exactly at the cap is a fit, so the ladder stops on the first rung.
    expect(seen).toHaveLength(1);
  });

  it('steps down through every rung and gives up when nothing fits', async () => {
    const seen: AvatarAttempt[] = [];
    const fitted = await fitAvatarToBudget((attempt) => {
      seen.push(attempt);
      return Promise.resolve(new Uint8Array(64 * 1024 + 1));
    });
    expect(fitted).toBeNull();
    expect(seen).toEqual([...FREENET_AVATAR_ATTEMPTS]);
  });

  it('drops quality at the ceiling first, and returns the rung that fit', async () => {
    const seen: AvatarAttempt[] = [];
    // The first rung is over the cap, the second one fits: the result must name
    // the SECOND rung, not the first — at 1024 px the second rung is the same
    // edge with a lower quality.
    const fitted = await fitAvatarToBudget((attempt) => {
      seen.push(attempt);
      const index = seen.length - 1;
      return Promise.resolve(new Uint8Array(index === 0 ? 70_000 : 40_000));
    });
    expect(fitted?.edge).toBe(FREENET_AVATAR_ATTEMPTS[1]?.maxEdge);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.maxEdge).toBe(seen[0]?.maxEdge);
    expect(seen[1]?.quality).toBeLessThan(seen[0]?.quality ?? 1);
  });

  it('skips a rung the encoder cannot produce instead of aborting', async () => {
    const seen: AvatarAttempt[] = [];
    const fitted = await fitAvatarToBudget((attempt) => {
      seen.push(attempt);
      // The first rung refuses outright; the second one produces a tiny image.
      return Promise.resolve(seen.length === 1 ? null : new Uint8Array(1_000));
    });
    expect(fitted?.bytes.length).toBe(1_000);
    expect(seen).toHaveLength(2);
    expect(fitted?.edge).toBe(FREENET_AVATAR_ATTEMPTS[1]?.maxEdge);
  });

  it('survives a rung that THROWS (review MED 1)', async () => {
    const seen: AvatarAttempt[] = [];
    const fitted = await fitAvatarToBudget((attempt) => {
      seen.push(attempt);
      // A detached bitmap, a rejected `toBlob` or a failing `arrayBuffer()`
      // rejects instead of returning null: that must cost the rung, not the
      // whole ladder.
      if (seen.length === 1) return Promise.reject(new Error('drawImage failed'));
      return Promise.resolve(new Uint8Array(2_000));
    });
    expect(fitted?.bytes.length).toBe(2_000);
    expect(seen).toHaveLength(2);
  });

  it('gives up only when every rung throws', async () => {
    expect(
      await fitAvatarToBudget(() => Promise.reject(new Error('boom'))),
    ).toBeNull();
  });

  it('starts at the 1024 px ceiling and drops quality before the edge', () => {
    // Every rung stays within the 1024 px ceiling.
    expect(FREENET_AVATAR_MAX_EDGE).toBe(1024);
    for (const attempt of FREENET_AVATAR_ATTEMPTS) {
      expect(attempt.maxEdge).toBeLessThanOrEqual(1024);
    }
    // The first rung is the full 1024 px ceiling at high quality.
    expect(FREENET_AVATAR_ATTEMPTS[0]).toEqual({ maxEdge: 1024, quality: 0.9 });
    // While the edge stays 1024, quality only ever drops (compression first).
    const fullSize = FREENET_AVATAR_ATTEMPTS.filter((a) => a.maxEdge === 1024);
    expect(fullSize.length).toBeGreaterThan(1);
    for (let i = 1; i < fullSize.length; i += 1) {
      expect(fullSize[i]!.quality).toBeLessThan(fullSize[i - 1]!.quality);
    }
    // Edge never increases down the ladder once it starts shrinking.
    const edges = FREENET_AVATAR_ATTEMPTS.map((a) => a.maxEdge);
    for (let i = 1; i < edges.length; i += 1) {
      expect(edges[i]!).toBeLessThanOrEqual(edges[i - 1]!);
    }
  });
});

describe('FreenetAvatarUrls (one object URL per author)', () => {
  it('creates a URL once and reuses it for the same version', () => {
    const sink = recordingSink();
    const urls = new FreenetAvatarUrls(sink);
    const avatar = { bytes: new Uint8Array(8), mime: 'image/webp' };

    const first = urls.set('author-a', 1, avatar);
    expect(first).toBe('blob:entei/1');
    expect(urls.has('author-a')).toBe(true);
    expect(urls.get('author-a')).toBe(first);
    expect(urls.size).toBe(1);
    // A second read of the same version (a re-render, a cache hit) must not
    // create a second URL: that is the leak this cache exists to prevent.
    expect(urls.set('author-a', 1, avatar)).toBe(first);
    expect(sink.created).toHaveLength(1);
    expect(sink.created[0]?.type).toBe('image/webp');
  });

  it('revokes the old URL when a newer version arrives', () => {
    const sink = recordingSink();
    const urls = new FreenetAvatarUrls(sink);
    const avatar = { bytes: new Uint8Array(8), mime: 'image/webp' };

    const first = urls.set('author-a', 1, avatar);
    const second = urls.set('author-a', 2, avatar);
    expect(second).not.toBe(first);
    expect(sink.revoked).toEqual([first!]);
    expect(urls.get('author-a')).toBe(second);
    expect(urls.size).toBe(1);
  });

  it('forgets and revokes when the avatar becomes unusable', () => {
    const sink = recordingSink();
    const urls = new FreenetAvatarUrls(sink);
    const first = urls.set('author-a', 1, { bytes: new Uint8Array(8), mime: 'image/webp' });

    expect(urls.set('author-a', 2, null)).toBeNull();
    expect(sink.revoked).toEqual([first!]);
    expect(urls.has('author-a')).toBe(false);
    expect(urls.size).toBe(0);
  });

  it('releases everything on clear', () => {
    const sink = recordingSink();
    const urls = new FreenetAvatarUrls(sink);
    const avatar = { bytes: new Uint8Array(8), mime: 'image/webp' };
    urls.set('author-a', 1, avatar);
    urls.set('author-b', 1, avatar);
    expect(urls.size).toBe(2);

    urls.clear();
    expect(urls.size).toBe(0);
    expect([...urls.snapshot().keys()]).toEqual([]);
    expect(sink.revoked).toHaveLength(2);
  });

  it('survives a runtime without a Blob registry', () => {
    const urls = new FreenetAvatarUrls({
      createUrl: () => {
        throw new Error('no blob registry');
      },
      revokeUrl: () => {},
    });
    expect(urls.set('author-a', 1, { bytes: new Uint8Array(8), mime: 'image/webp' })).toBeNull();
    expect(urls.has('author-a')).toBe(false);
  });
});

describe('applyCachedAvatars (the cache read path)', () => {
  function row(overrides: Partial<CachedAvatarRow> = {}): CachedAvatarRow {
    return {
      authorId: 'author-a',
      version: 3,
      avatarMime: 'image/webp',
      avatarBase64: base64OfSize(1_024),
      ...overrides,
    };
  }

  it('turns cached rows into object URLs', () => {
    const sink = recordingSink();
    const urls = new FreenetAvatarUrls(sink);
    applyCachedAvatars(urls, [row(), row({ authorId: 'author-b', version: 1 })]);

    expect([...urls.snapshot().keys()]).toEqual(['author-a', 'author-b']);
    expect(sink.created).toHaveLength(2);
    expect(urls.get('author-a')).toBe('blob:entei/1');
  });

  it('refuses an oversized or non-image cached avatar (fail-closed)', () => {
    const sink = recordingSink();
    const urls = new FreenetAvatarUrls(sink);
    applyCachedAvatars(urls, [
      row({ authorId: 'too-big', avatarBase64: base64OfSize(64 * 1024 + 1) }),
      row({ authorId: 'not-image', avatarMime: 'application/octet-stream' }),
    ]);
    // Neither author gets a URL: the renderer keeps the default picture, the
    // same state as an unfetched profile.
    expect(urls.size).toBe(0);
    expect(sink.created).toHaveLength(0);
  });

  it('re-reading the same version keeps the existing URL', () => {
    const sink = recordingSink();
    const urls = new FreenetAvatarUrls(sink);
    applyCachedAvatars(urls, [row()]);
    const first = urls.get('author-a');
    applyCachedAvatars(urls, [row()]);
    expect(urls.get('author-a')).toBe(first);
    expect(sink.created).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------ */
/* The own-avatar encode path (fake canvas host)                            */
/* ------------------------------------------------------------------------ */

interface FakeHost {
  restore: () => void;
  closed: () => number;
  attempts: () => AvatarAttempt[];
}

/**
 * Install a `document` + `createImageBitmap` pair for `shareLocalAvatar`.
 *
 * `encode` receives the canvas stub (so a test can read the edge the ladder
 * asked for) and returns the bytes the fake encoder "produced", or `null` to
 * model a canvas that refuses.
 */
function installFakeHost(options: {
  encode: (
    canvas: { width: number; height: number },
    mime: string,
    quality: number,
  ) => { bytes: Uint8Array; type?: string } | null;
  bitmapFails?: boolean;
  edge?: number;
}): FakeHost {
  const attempts: AvatarAttempt[] = [];
  let closed = 0;
  const edge = options.edge ?? 256;
  const host = globalThis as unknown as Record<string, unknown>;
  const previousDocument = host.document;
  const previousBitmap = host.createImageBitmap;

  host.document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element ${tag}`);
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => {} }),
        toBlob: (
          callback: (blob: Blob | null) => void,
          mime: string,
          quality: number,
        ) => {
          attempts.push({ maxEdge: canvas.width, quality });
          const out = options.encode(canvas, mime, quality);
          callback(
            out === null
              ? null
              : // Copied into a fresh array: a plain `Uint8Array` is
                // `Uint8Array<ArrayBufferLike>` to TS 5.7+, which `BlobPart`
                // does not accept.
                new Blob([new Uint8Array(out.bytes)], { type: out.type ?? mime }),
          );
        },
      };
      return canvas;
    },
  };
  host.createImageBitmap = async () => {
    if (options.bitmapFails === true) throw new Error('cannot decode');
    return {
      width: edge,
      height: edge,
      close: () => {
        closed += 1;
      },
    };
  };
  return {
    closed: () => closed,
    attempts: () => [...attempts],
    restore: () => {
      host.document = previousDocument;
      host.createImageBitmap = previousBitmap;
    },
  };
}

describe('shareLocalAvatar (own avatar → 64 KiB)', () => {
  const dataUrl = avatarDataUrl('image/webp', base64OfSize(2_048));
  let host: FakeHost | null = null;

  afterEach(() => {
    host?.restore();
    host = null;
  });

  it('reports a bundled path as nothing to share (not an error)', async () => {
    expect(await shareLocalAvatar('/avatars/3.webp')).toEqual({ kind: 'bundled' });
    expect(await shareLocalAvatar('')).toEqual({ kind: 'bundled' });
  });

  it('reports "unsupported" outside a browser', async () => {
    // The test host has no `document`: the profile still publishes, without a
    // picture, and the editor shows its message.
    expect(await shareLocalAvatar(dataUrl)).toEqual({
      kind: 'failed',
      reason: 'unsupported',
    });
  });

  it('re-encodes to a data URL that fits the cap', async () => {
    host = installFakeHost({
      encode: () => ({ bytes: new Uint8Array(40_000) }),
    });
    const result = await shareLocalAvatar(dataUrl);
    expect(result.kind).toBe('shared');
    if (result.kind !== 'shared') throw new Error('expected a shared avatar');
    expect(result.mime).toBe('image/webp');
    expect(result.edge).toBe(FREENET_AVATAR_ATTEMPTS[0]?.maxEdge);
    expect(result.bytes).toBe(40_000);
    expect(result.dataUrl.startsWith('data:image/webp;base64,')).toBe(true);
    // The bitmap is always closed, even on the success path.
    expect(host.closed()).toBe(1);
  });

  it('shrinks until it fits, and stops at the first rung that does', async () => {
    host = installFakeHost({
      edge: 4096,
      // 70 KB until the edge drops to 128 px, then 30 KB.
      encode: (canvas) => ({ bytes: new Uint8Array(canvas.width > 128 ? 70_000 : 30_000) }),
    });
    const result = await shareLocalAvatar(dataUrl);
    expect(result.kind).toBe('shared');
    if (result.kind !== 'shared') throw new Error('expected a shared avatar');
    expect(result.edge).toBe(128);
    expect(result.bytes).toBe(30_000);
    // The ladder walked down to the first 128 px rung and stopped there.
    const firstFit = FREENET_AVATAR_ATTEMPTS.findIndex((attempt) => attempt.maxEdge <= 128);
    expect(host.attempts().map((attempt) => attempt.maxEdge)).toEqual(
      FREENET_AVATAR_ATTEMPTS.slice(0, firstFit + 1).map((attempt) => attempt.maxEdge),
    );
  });

  it('caps a 4096 px source at 1024 px and keeps the shared bytes under 64 KiB', async () => {
    host = installFakeHost({
      edge: 4096,
      encode: () => ({ bytes: new Uint8Array(40_000) }),
    });
    const result = await shareLocalAvatar(dataUrl);
    expect(result.kind).toBe('shared');
    if (result.kind !== 'shared') throw new Error('expected a shared avatar');
    // The first attempt never asks for more than 1024 px, and a 4096 px source
    // is scaled to fit the ceiling rather than kept at full size.
    expect(host.attempts()[0]?.maxEdge).toBe(1024);
    expect(result.edge).toBeLessThanOrEqual(1024);
    expect(result.bytes).toBeLessThanOrEqual(FREENET_MAX_AVATAR_BYTES);
  });

  it('reports a picture that cannot be fitted instead of publishing it', async () => {
    host = installFakeHost({
      encode: () => ({ bytes: new Uint8Array(64 * 1024 + 1) }),
    });
    const result = await shareLocalAvatar(dataUrl);
    expect(result).toEqual({ kind: 'failed', reason: 'over-budget' });
    expect(host.attempts()).toHaveLength(FREENET_AVATAR_ATTEMPTS.length);
    expect(host.closed()).toBe(1);
  });

  it('treats a browser that ignored the format as a failed rung', async () => {
    host = installFakeHost({
      // Chrome/WebView2 honour WebP; a host that answers PNG must not ship a
      // PNG (several times larger) as if it were the requested WebP.
      encode: () => ({ bytes: new Uint8Array(1_000), type: 'image/png' }),
    });
    expect(await shareLocalAvatar(dataUrl)).toEqual({
      kind: 'failed',
      reason: 'over-budget',
    });
  });

  it('reports an undecodable image', async () => {
    host = installFakeHost({ encode: () => null, bitmapFails: true });
    expect(await shareLocalAvatar(dataUrl)).toEqual({ kind: 'failed', reason: 'decode' });
  });

  it('never upscales a small source', async () => {
    host = installFakeHost({
      edge: 64,
      encode: () => ({ bytes: new Uint8Array(4_000) }),
    });
    await shareLocalAvatar(dataUrl);
    // The first rung asks for 1024 px but the source is 64 px.
    expect(host.attempts()[0]?.maxEdge).toBe(64);
  });
});

describe('resolvePostAvatar (the display rule)', () => {
  const avatars = new Map([['author-b', 'blob:entei/b']]);

  it('uses the shared avatar for another author who has one', () => {
    expect(
      resolvePostAvatar({ authorId: 'author-b', avatar: '/avatars/3.webp' }, avatars, 'self'),
    ).toBe('blob:entei/b');
  });

  it('keeps the post default when the other author shares nothing', () => {
    expect(
      resolvePostAvatar({ authorId: 'author-c', avatar: '/avatars/7.webp' }, avatars, 'self'),
    ).toBe('/avatars/7.webp');
  });

  it('never downgrades our own picture to the published copy', () => {
    // Our own post renders the full local image even when a shared (smaller)
    // one is cached for this identity.
    const own = new Map([['self', 'blob:entei/self']]);
    expect(
      resolvePostAvatar({ authorId: 'self', avatar: 'data:image/webp;base64,TWFu' }, own, 'self'),
    ).toBe('data:image/webp;base64,TWFu');
  });

  it('shows our CURRENT local picture for every own post', () => {
    // A past post keeps the picture it was written with; the display follows
    // the profile, so changing it updates every row.
    expect(
      resolvePostAvatar(
        { authorId: 'self', avatar: '/avatars/1.webp' },
        new Map(),
        'self',
        '/avatars/9.webp',
      ),
    ).toBe('/avatars/9.webp');
  });

  it('never substitutes our picture for another author', () => {
    expect(
      resolvePostAvatar(
        { authorId: 'author-b', avatar: '/avatars/3.webp' },
        avatars,
        'self',
        '/avatars/9.webp',
      ),
    ).toBe('blob:entei/b');
    expect(
      resolvePostAvatar(
        { authorId: 'author-c', avatar: '/avatars/7.webp' },
        avatars,
        'self',
        '/avatars/9.webp',
      ),
    ).toBe('/avatars/7.webp');
  });

  it('holds the decision while the local profile is unknown (LOW)', () => {
    // `selfAuthorId === null`: we cannot tell whether the post is ours, so the
    // local picture stays instead of flashing the smaller one.
    expect(
      resolvePostAvatar({ authorId: 'self', avatar: '/avatars/3.webp' }, avatars, null),
    ).toBe('/avatars/3.webp');
  });

  it('falls back for a reply or a post with no author id', () => {
    expect(resolvePostAvatar({ avatar: '/avatars/1.webp' }, avatars, 'self')).toBe(
      '/avatars/1.webp',
    );
    expect(resolvePostAvatar({ authorId: null, avatar: '/avatars/2.webp' }, avatars, 'self')).toBe(
      '/avatars/2.webp',
    );
  });
});

describe('sharedAvatarForPublish (review Q1)', () => {
  const shared = {
    kind: 'shared' as const,
    dataUrl: 'data:image/webp;base64,TWFu',
    mime: 'image/webp',
    edge: 256,
    bytes: 3,
  };

  it('publishes the re-encoded picture and says nothing', () => {
    expect(sharedAvatarForPublish(shared, null)).toEqual({
      publish: shared.dataUrl,
      report: false,
    });
  });

  it('keeps the previously shared picture when the re-encode fails', () => {
    // Last-write-wins: publishing '' would destroy the old picture everywhere.
    expect(
      sharedAvatarForPublish({ kind: 'failed', reason: 'over-budget' }, 'data:image/webp;base64,OLD'),
    ).toEqual({ publish: 'data:image/webp;base64,OLD', report: true });
  });

  it('publishes without a picture when there is nothing to keep', () => {
    expect(sharedAvatarForPublish({ kind: 'failed', reason: 'decode' }, null)).toEqual({
      publish: '',
      report: true,
    });
  });

  it('drops the old picture for a bundled avatar, silently', () => {
    expect(sharedAvatarForPublish({ kind: 'bundled' }, 'data:image/webp;base64,OLD')).toEqual({
      publish: '',
      report: false,
    });
  });
});
