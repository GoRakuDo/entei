/**
 * nakama-feed-mapping — pure FeedView → existing Home timeline shapes.
 * ---------------------------------------------------------------------------
 * The Home feed renders one UI (`TimelinePost` / `TimelineComment`). In Tauri
 * the source of truth is the Nakama `FeedView`; this module turns it into
 * those shapes with zero duplicate state:
 *
 * - display name / `@handle` / avatar come from the `ProfileView` attached to
 *   every post/comment (the service resolves the **latest** `profile.core`),
 *   never from a baked-in post snapshot;
 * - legacy placeholders (`Kitsune-XXXX`, `@kitsune_xxxx`) are removed through
 *   the shared `normalizeProfileDisplay` rule (same rule as local rows);
 * - posts/comments/likes are deduplicated by id (defensive: ダブり0) and no
 *   distinct entry is dropped (消失0).
 *
 * Pure (no React, no DOM) so the build-time invariant gate can exercise it.
 * ---------------------------------------------------------------------------
 */

import type {
  FeedView,
  PostView,
  ProfileView,
  PublishedFileView,
} from './entei-nakama-client';
import { getCachedNakamaAvatar } from './entei-nakama-client';
import {
  normalizeProfileDisplay,
  type ProfileDisplay,
} from '@/features/timeline/profile-display';
import type {
  TimelineComment,
  TimelinePost,
} from '@/features/timeline/timeline-store';

/** Resolved author display for one Nakama `ProfileView`. */
export interface NakamaAuthorView extends ProfileDisplay {
  avatar: string;
}

/** Map one latest-profile view to the feed's author fields. */
export function nakamaProfileAuthor(profile: ProfileView): NakamaAuthorView {
  const display = normalizeProfileDisplay(profile.displayName, profile.handle);
  const avatar =
    typeof profile.blobHash === 'string' && profile.blobHash.length > 0
      ? getCachedNakamaAvatar(profile.blobHash)
      : '';
  return { name: display.name, handle: display.handle, avatar };
}

export interface NakamaFeedMapping {
  posts: TimelinePost[];
  comments: TimelineComment[];
  likedIds: string[];
  likeCounts: Record<string, number>;
  /** Unique blob hashes the feed needs (for the avatar prefetch pass). */
  avatarHashes: string[];
}

/**
 * Convert one resolved `FeedView` into feed rows.
 *
 * Dedupe rules: a post id appears once (first occurrence wins), a comment id
 * appears once globally, liked ids are a set, and `likeCounts` is keyed by the
 * post id. Every distinct input entry is preserved.
 */
export function mapNakamaFeed(feed: FeedView): NakamaFeedMapping {
  const postsById = new Map<string, TimelinePost>();
  const commentsById = new Map<string, TimelineComment>();
  const likedIds = new Set<string>();
  const likeCounts: Record<string, number> = {};
  const avatarHashes = new Set<string>();
  const sourcePosts: readonly PostView[] = Array.isArray(feed.posts) ? feed.posts : [];

  for (const post of sourcePosts) {
    if (typeof post.id !== 'string' || post.id.length === 0) continue;
    if (!postsById.has(post.id)) {
      const author = nakamaProfileAuthor(post.author);
      if (typeof post.author?.blobHash === 'string' && post.author.blobHash.length > 0) {
        avatarHashes.add(post.author.blobHash);
      }
      postsById.set(post.id, {
        id: post.id,
        authorId: post.authorId,
        authorName: author.name,
        authorHandle: author.handle,
        avatar: author.avatar,
        message: post.message,
        createdAt: post.createdAtMs,
        commentsEnabled: post.commentsEnabled !== false,
      });
      likeCounts[post.id] =
        typeof post.likeCount === 'number' && Number.isFinite(post.likeCount)
          ? Math.max(0, post.likeCount)
          : 0;
      if (post.likedByMe === true) likedIds.add(post.id);
    }

    const comments = Array.isArray(post.comments)
      ? post.comments
      : [];
    for (const comment of comments) {
      if (typeof comment.id !== 'string' || comment.id.length === 0) continue;
      if (commentsById.has(comment.id)) continue;
      const author = nakamaProfileAuthor(comment.author);
      if (
        typeof comment.author?.blobHash === 'string' &&
        comment.author.blobHash.length > 0
      ) {
        avatarHashes.add(comment.author.blobHash);
      }
      commentsById.set(comment.id, {
        id: comment.id,
        postId: comment.postId.length > 0 ? comment.postId : post.id,
        authorId: comment.authorId,
        author: { name: author.name, handle: author.handle, avatar: author.avatar },
        text: comment.message,
        createdAt: comment.createdAtMs,
      });
    }
  }

  return {
    posts: [...postsById.values()],
    comments: [...commentsById.values()],
    likedIds: [...likedIds],
    likeCounts,
    avatarHashes: [...avatarHashes],
  };
}

/**
 * Build one optimistic `TimelinePost` from a publish reply when the follow-up
 * feed refresh fails (the remote write already succeeded).
 */
export function timelinePostFromPublished(
  file: PublishedFileView,
  author: { name: string; handle: string; avatar: string; authorId?: string },
  fallbackCommentsEnabled: boolean,
): TimelinePost {
  const body =
    typeof file.body === 'object' && file.body !== null && !Array.isArray(file.body)
      ? (file.body as Record<string, unknown>)
      : {};
  const message = typeof body.message === 'string' ? body.message : '';
  const commentsEnabled =
    typeof body.comments_enabled === 'boolean'
      ? body.comments_enabled
      : fallbackCommentsEnabled;
  return {
    id: file.id,
    authorId: file.authorId,
    authorName: author.name,
    authorHandle: author.handle,
    avatar: author.avatar,
    message,
    createdAt: file.createdAtMs,
    commentsEnabled,
  };
}
