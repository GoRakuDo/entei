/**
 * Timeline loading skeletons (feed + comment thread).
 * ---------------------------------------------------------------------------
 * Pure presentation: no data, no effects. The island decides WHEN they show
 * (first load of the local store + the Freenet read has not settled yet) and
 * renders them in place of the feed list / the thread replies.
 *
 * Geometry mirrors the real rows so nothing jumps when the data lands:
 * - feed block: muted divider, 56px avatar circle + two author bars, three
 *   full-width body lines, then a row of three short action bars;
 * - comment block: the shared 36px avatar column + author / body bars.
 *
 * Accessibility: the blocks themselves are `aria-hidden` decoration; a single
 * visually hidden `role="status"` line announces "loading" to screen readers.
 * No `<li>` is rendered here, so tests that count `listitem` == posts keep
 * passing.
 */

'use client';

/** Number of placeholder post blocks in the feed skeleton. */
export const TIMELINE_SKELETON_POST_COUNT = 3;

/** Number of placeholder comment rows in the thread skeleton. */
export const TIMELINE_SKELETON_COMMENT_COUNT = 2;

function SkeletonBar({ variant }: { variant: string }) {
  return (
    <span
      className={`entei-timeline-skeleton-bar entei-timeline-skeleton-bar--${variant}`}
    />
  );
}

function SkeletonPostBlock() {
  return (
    <div className="entei-timeline-skeleton-post">
      <div className="entei-timeline-skeleton-head">
        <span className="entei-timeline-skeleton-avatar" />
        <div className="entei-timeline-skeleton-author">
          <SkeletonBar variant="name" />
          <SkeletonBar variant="handle" />
        </div>
      </div>
      <div className="entei-timeline-skeleton-body">
        <SkeletonBar variant="line" />
        <SkeletonBar variant="line" />
        <SkeletonBar variant="line" />
      </div>
      <div className="entei-timeline-skeleton-actions">
        <SkeletonBar variant="action" />
        <SkeletonBar variant="action" />
        <SkeletonBar variant="action" />
      </div>
    </div>
  );
}

function SkeletonCommentBlock() {
  return (
    <div className="entei-timeline-skeleton-comment">
      <span className="entei-timeline-skeleton-avatar" />
      <div className="entei-timeline-skeleton-author">
        <SkeletonBar variant="name" />
        <SkeletonBar variant="line" />
        <SkeletonBar variant="handle" />
      </div>
    </div>
  );
}

/** Feed list placeholder: three post blocks under a shared top divider. */
export function TimelineFeedSkeleton({ statusLabel }: { statusLabel: string }) {
  return (
    <div className="entei-timeline-skeleton" role="status" aria-live="polite">
      <span className="entei-sr-only">{statusLabel}</span>
      <div className="entei-timeline-skeleton-list" aria-hidden="true">
        {Array.from({ length: TIMELINE_SKELETON_POST_COUNT }, (_, index) => (
          <SkeletonPostBlock key={index} />
        ))}
      </div>
    </div>
  );
}

/** Thread replies placeholder shown while the comment thread is loading. */
export function TimelineThreadSkeleton({
  statusLabel,
}: {
  statusLabel: string;
}) {
  return (
    <div
      className="entei-timeline-skeleton entei-timeline-skeleton--thread"
      role="status"
      aria-live="polite"
    >
      <span className="entei-sr-only">{statusLabel}</span>
      <div className="entei-timeline-skeleton-comments" aria-hidden="true">
        {Array.from({ length: TIMELINE_SKELETON_COMMENT_COUNT }, (_, index) => (
          <SkeletonCommentBlock key={index} />
        ))}
      </div>
    </div>
  );
}
