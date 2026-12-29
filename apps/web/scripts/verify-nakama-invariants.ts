#!/usr/bin/env bun
/**
 * verify-nakama-invariants — mandatory build gate for Entei's Nakama wiring.
 * ---------------------------------------------------------------------------
 * Runs before every `astro build` (`bun run build`). Any single violation
 * prints a FAIL line and exits 1, cancelling the build immediately.
 *
 * Checks:
 * 1. IPC contract 1:1 with `plugins/tauri-plugin-entei-nakama/src/lib.rs` +
 *    `service.rs`: the 12 command names, `plugin:entei-nakama|nakama_*` ids,
 *    every camelCase argument (required vs Option) and every camelCase DTO
 *    field (BlobPayload, PublishedFileView, MasterDropReport, SyncReportView,
 *    NakamaUpdatedEvent, NakamaMasterDropEvent, ProfileView, CommentView,
 *    PostView, FeedView, IdentityBackupView, NakamaStatus).
 * 2. Secret/blob trace discipline: backup commands, raw blob read and binary
 *    avatar publish are marked `sensitive` and bypass `tracedInvoke`.
 * 3. UI wiring: TimelineFeed / ProfileDashboard / OnboardingApp /
 *    FreenetShareCard use the client entry points.
 * 4. Multi-user / multi-device invariants exercised against the pure feed
 *    mapping: no duplicates, no dropped entries, zero placeholder pseudonyms,
 *    10 successive name/UID/avatar updates keep the latest, Master physical
 *    drop never resurrects rows and leaves profile intact, schema up/down
 *    compatibility.
 * 5. `apps/web/package.json` build script starts with this gate.
 * ---------------------------------------------------------------------------
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  mapNakamaFeed,
  nakamaProfileAuthor,
  timelinePostFromPublished,
} from '../src/features/nakama/nakama-feed-mapping';
import { getCachedNakamaAvatar } from '../src/features/nakama/entei-nakama-client';
import type {
  CommentView,
  FeedView,
  PostView,
  ProfileView,
  PublishedFileView,
} from '../src/features/nakama/entei-nakama-client';

const WEB_ROOT = resolve(import.meta.dir, '..');
const REPO_ROOT = resolve(WEB_ROOT, '..', '..');
const NAKAMA_PLUGIN_SRC = resolve(
  REPO_ROOT,
  'plugins',
  'tauri-plugin-entei-nakama',
  'src',
);

const failures: string[] = [];
let checks = 0;

function check(name: string, condition: boolean, detail = ''): void {
  checks += 1;
  if (!condition) {
    failures.push(detail.length > 0 ? `${name} — ${detail}` : name);
  }
}

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

function camelCase(snake: string): string {
  return snake.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

const libRs = readText(resolve(NAKAMA_PLUGIN_SRC, 'lib.rs'));
const serviceRs = readText(resolve(NAKAMA_PLUGIN_SRC, 'service.rs'));
const schemaRs = readText(resolve(NAKAMA_PLUGIN_SRC, 'schema.rs'));
const clientTs = readText(
  resolve(WEB_ROOT, 'src', 'features', 'nakama', 'entei-nakama-client.ts'),
);
const mappingTs = readText(
  resolve(WEB_ROOT, 'src', 'features', 'nakama', 'nakama-feed-mapping.ts'),
);
const syncTs = readText(
  resolve(WEB_ROOT, 'src', 'features', 'nakama', 'nakama-profile-sync.ts'),
);
const timelineTsx = readText(
  resolve(WEB_ROOT, 'src', 'components', 'home', 'TimelineFeed.tsx'),
);
const profileTsx = readText(
  resolve(WEB_ROOT, 'src', 'components', 'player', 'ProfileDashboard.tsx'),
);
const onboardingTsx = readText(
  resolve(WEB_ROOT, 'src', 'components', 'onboarding', 'OnboardingApp.tsx'),
);
const shareCardTsx = readText(
  resolve(WEB_ROOT, 'src', 'components', 'settings', 'FreenetShareCard.tsx'),
);
const packageJson = JSON.parse(readText(resolve(WEB_ROOT, 'package.json'))) as {
  scripts?: Record<string, string>;
};

/* ------------------------------------------------------------------------ */
/* 1. Rust → TS IPC contract                                                 */
/* ------------------------------------------------------------------------ */

const handlerMatch = /tauri::generate_handler!\[([\s\S]*?)\]/.exec(libRs);
const rustCommands = handlerMatch
  ? handlerMatch[1]!
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
  : [];
check(
  'Rust handler list exposes the 12 Nakama commands',
  rustCommands.length === 12,
  `found ${rustCommands.length}: ${rustCommands.join(', ')}`,
);

/** Rust command map: name -> [{ name, optional }] (state excluded). */
const rustCommandArgs = new Map<string, Array<{ name: string; optional: boolean }>>();
const commandFnRe =
  /#\[tauri::command\]\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([\s\S]*?)\)\s*->/g;
for (const match of libRs.matchAll(commandFnRe)) {
  const fnName = match[1]!;
  const rawParams = match[2]!
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/state\s*:\s*State<[\s\S]*?>/g, '');
  const params: Array<{ name: string; optional: boolean }> = [];
  for (const piece of rawParams.split(',')) {
    const trimmed = piece.trim();
    if (trimmed.length === 0) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const name = trimmed.slice(0, colon).trim();
    const type = trimmed.slice(colon + 1).trim();
    params.push({
      name: camelCase(name),
      optional: /^Option\s*</.test(type),
    });
  }
  rustCommandArgs.set(fnName, params);
}
check(
  'Rust parses all 12 command signatures',
  rustCommandArgs.size === 12,
  `parsed ${rustCommandArgs.size}`,
);
for (const cmd of rustCommands) {
  check(`Rust command ${cmd} has a parsed signature`, rustCommandArgs.has(cmd));
}

/** TS contract entries from the client source. */
interface TsContractEntry {
  key: string;
  command: string;
  args: string;
  sensitive: boolean;
}
const tsContract: TsContractEntry[] = [];
const contractRe =
  /^\s*(\w+):\s*\{\s*command:\s*'([^']+)',\s*args:\s*'(\w+)'([^}]*)\},?\s*$/gm;
for (const match of clientTs.matchAll(contractRe)) {
  tsContract.push({
    key: match[1]!,
    command: match[2]!,
    args: match[3]!,
    sensitive: /sensitive:\s*true/.test(match[4] ?? ''),
  });
}
const tsContractByKey = new Map(tsContract.map((entry) => [entry.key, entry]));
check(
  'TS contract declares exactly the 12 Rust commands',
  tsContract.length === 12 &&
    rustCommands.every((cmd) => tsContractByKey.has(cmd)) &&
    tsContract.every((entry) => rustCommands.includes(entry.key)),
  `TS keys: ${tsContract.map((entry) => entry.key).join(', ')}`,
);
for (const cmd of rustCommands) {
  const entry = tsContractByKey.get(cmd);
  if (entry === undefined) continue;
  check(
    `command id for ${cmd} is plugin:entei-nakama|${cmd}`,
    entry.command === `plugin:entei-nakama|${cmd}`,
    entry.command,
  );
  check(
    `client invokes ${cmd} through callCommand`,
    clientTs.includes(`callCommand('${cmd}'`),
  );
}

/** TS interfaces (field -> optional). */
const tsInterfaces = new Map<string, Map<string, boolean>>();
const interfaceRe = /export interface (\w+)[^{]*\{([\s\S]*?)\n\}/g;
for (const match of clientTs.matchAll(interfaceRe)) {
  const fields = new Map<string, boolean>();
  const fieldRe = /^\s*(\w+)(\?)?\s*:/gm;
  for (const field of match[2]!.matchAll(fieldRe)) {
    fields.set(field[1]!, field[2] === '?');
  }
  tsInterfaces.set(match[1]!, fields);
}

/** Argument parity: every Rust command parameter (camelCase + Option). */
for (const [cmd, params] of rustCommandArgs) {
  const entry = tsContractByKey.get(cmd);
  if (entry === undefined) continue;
  const tsFields = tsInterfaces.get(entry.args);
  if (tsFields === undefined) {
    check(`TS args interface ${entry.args} exists for ${cmd}`, false);
    continue;
  }
  const expected = new Map(params.map((param) => [param.name, param.optional]));
  check(
    `${cmd} argument names match Rust 1:1`,
    expected.size === tsFields.size &&
      [...expected.keys()].every((key) => tsFields.has(key)),
    `Rust [${[...expected.keys()].join(', ')}] vs TS [${[...tsFields.keys()].join(', ')}]`,
  );
  for (const [key, optional] of expected) {
    if (tsFields.has(key)) {
      check(
        `${cmd} arg ${key} optional=${optional} matches Rust Option`,
        tsFields.get(key) === optional,
      );
    }
  }
}

/** DTO field parity: Rust `rename_all = "camelCase"` structs ↔ TS interfaces. */
function rustCamelStructs(source: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const structRe = /pub struct (\w+)\s*\{([\s\S]*?)\n\}/g;
  for (const match of source.matchAll(structRe)) {
    const name = match[1]!;
    const start = match.index ?? 0;
    const header = source.slice(Math.max(0, start - 240), start);
    if (!/rename_all\s*=\s*"camelCase"/.test(header)) continue;
    const fields: string[] = [];
    for (const line of match[2]!.matchAll(/^\s*pub\s+(\w+)\s*:/gm)) {
      fields.push(camelCase(line[1]!));
    }
    out.set(name, fields);
  }
  return out;
}

const rustDtos = new Map<string, string[]>([
  ...rustCamelStructs(libRs),
  ...rustCamelStructs(serviceRs),
]);
check(
  'Rust exposes all 12 camelCase DTO structs',
  rustDtos.size === 12,
  `found ${rustDtos.size}: ${[...rustDtos.keys()].join(', ')}`,
);
for (const [name, rustFields] of rustDtos) {
  const tsFields = tsInterfaces.get(name);
  if (tsFields === undefined) {
    check(`TS DTO ${name} exists`, false);
    continue;
  }
  const rustSet = new Set(rustFields);
  check(
    `DTO ${name} camelCase fields match Rust 1:1`,
    rustSet.size === tsFields.size &&
      [...rustSet].every((field) => tsFields.has(field)),
    `Rust [${[...rustSet].join(', ')}] vs TS [${[...tsFields.keys()].join(', ')}]`,
  );
}

/* ------------------------------------------------------------------------ */
/* 2. Secret / blob trace discipline                                         */
/* ------------------------------------------------------------------------ */

for (const key of [
  'nakama_backup_fetch',
  'nakama_backup_export_publish',
  'nakama_get_blob',
  'nakama_publish_profile',
]) {
  check(
    `${key} is marked sensitive (bypasses tracedInvoke)`,
    tsContractByKey.get(key)?.sensitive === true,
  );
}
const callCommandStart = clientTs.indexOf('async function callCommand(');
const callCommandEnd = clientTs.indexOf('/* Defensive reply parsers', callCommandStart);
const callCommandBody =
  callCommandStart >= 0 && callCommandEnd > callCommandStart
    ? clientTs.slice(callCommandStart, callCommandEnd)
    : '';
check(
  'callCommand uses raw invoke for sensitive commands',
  callCommandBody.includes("if ('sensitive' in entry && entry.sensitive === true)") &&
    callCommandBody.includes('return invoke(entry.command, payload);'),
);
check(
  'callCommand only calls tracedInvoke in the non-sensitive branch',
  callCommandBody.includes('return tracedInvoke(entry.command, payload);') &&
    callCommandBody.indexOf('return invoke(entry.command, payload);') <
      callCommandBody.indexOf('return tracedInvoke(entry.command, payload);'),
  'raw invoke branch must precede tracedInvoke',
);
const tracedInvokeCalls = (clientTs.match(/tracedInvoke\(/g) ?? []).length;
check(
  'client has exactly one tracedInvoke call site (non-sensitive branch)',
  tracedInvokeCalls === 1,
  `found ${tracedInvokeCalls}`,
);
check(
  'profile sync reads the encrypted backup through the sensitive export helper',
  syncTs.includes('exportFreenetIdentityBackup') &&
    syncTs.includes('nakamaBackupExportPublish'),
);
for (const secretToken of ['encryptedBlobB64', 'dataBase64']) {
  const traceLines = [...syncTs.matchAll(/trace\(([^\n]*)/g)].filter((m) =>
    (m[1] ?? '').includes(secretToken),
  );
  check(
    `trace calls never log ${secretToken}`,
    traceLines.length === 0,
  );
}

/* ------------------------------------------------------------------------ */
/* 3. UI wiring static checks                                                */
/* ------------------------------------------------------------------------ */

const timelineMustContain = [
  'nakamaListTimeline({ days: 14, limit: 200 })',
  'mapNakamaFeed(',
  'nakamaPublishPost(',
  'nakamaPublishComment(',
  'nakamaToggleLike(',
  "nakamaMasterDrop({ scope: 'file', target })",
  'nakamaSyncNow()',
  'listenNakamaUpdated(',
  'listenNakamaMasterDrop(',
  'if (nakamaActive) return postDisplay(post);',
  'setLocalPosts(mapped.posts);',
  'replyToCopy',
];
for (const needle of timelineMustContain) {
  check(`TimelineFeed wiring contains ${needle}`, timelineTsx.includes(needle));
}
check(
  'Nakama feed replaces state (no stale local merge / resurrection)',
  /const applyNakamaFeed = useCallback[\s\S]*?setLocalPosts\(mapped\.posts\);/.test(
    timelineTsx,
  ) &&
    !/const applyNakamaFeed = useCallback[\s\S]*?mergePostsById/.test(
      timelineTsx.slice(
        timelineTsx.indexOf('const applyNakamaFeed'),
        timelineTsx.indexOf('const refreshFromNakamaFeed'),
      ),
    ),
);
check(
  'TimelineFeed owner delete failure restores row and raises toast.error',
  /timeline_delete_failed[\s\S]{0,400}applyDeleted\(false\);[\s\S]{0,120}toast\.error\(t\.deleteFailed\);/.test(
    timelineTsx,
  ),
);
check(
  'ProfileDashboard publishes on save and syncs on mount',
  profileTsx.includes('publishLocalProfileToNakama(next)') &&
    profileTsx.includes('syncLocalProfileFromNakama()'),
);
check(
  'OnboardingApp wires sync+backup probe, 3-way error UI, import restore, profile sync and non-blocking publish',
  onboardingTsx.includes('nakamaBackupFetch({ discordId })') &&
    onboardingTsx.includes('no-peers-reached') &&
    onboardingTsx.includes("step === 'backup-failed'") &&
    onboardingTsx.includes('t.backupRetry') &&
    onboardingTsx.includes('t.backupContinueWithout') &&
    onboardingTsx.includes('onboarding-account-processing') &&
    onboardingTsx.includes('t.accountProcessing') &&
    onboardingTsx.includes('importFreenetIdentityBackup(pendingBackupBlob, password)') &&
    onboardingTsx.includes('beginOnboardingNakamaPublish(') &&
    onboardingTsx.includes('syncLocalProfileFromNakama({') &&
    onboardingTsx.indexOf('await nakamaSyncNow()') >= 0 &&
    onboardingTsx.indexOf('await nakamaSyncNow()') <
      onboardingTsx.indexOf('await nakamaBackupFetch({ discordId })'),
  'sync must run before the local backup lookup',
);
check(
  'FreenetShareCard shows live Nakama status line',
  shareCardTsx.includes('nakamaStatus()') &&
    shareCardTsx.includes('dict.statusLine') &&
    shareCardTsx.includes('knownPeerCount') &&
    shareCardTsx.includes('storageUsageBytes'),
);
check(
  'Avatar cache is fail-closed and silent on error',
  clientTs.includes("data:image/webp;base64,") &&
    clientTs.includes("rememberAvatar(hash, '')") &&
    mappingTs.includes('getCachedNakamaAvatar'),
);
check(
  'Missing avatar resolves to empty string',
  getCachedNakamaAvatar('missing-hash') === '' &&
    getCachedNakamaAvatar(null) === '',
);

/* ------------------------------------------------------------------------ */
/* 4. Multi-user / multi-device invariants                                   */
/* ------------------------------------------------------------------------ */

function profile(
  authorId: string,
  displayName: string,
  handle: string,
  blobHash: string | null = null,
  version = 1,
): ProfileView {
  return {
    authorId,
    displayName,
    handle,
    bio: '',
    blobHash,
    version,
    updatedAtMs: 1000 + version,
  };
}

function comment(
  id: string,
  postId: string,
  author: ProfileView,
  message: string,
  createdAtMs = 50,
): CommentView {
  return {
    id,
    postId,
    authorId: author.authorId,
    author,
    message,
    replyToCopy: '',
    createdAtMs,
  };
}

function post(
  id: string,
  author: ProfileView,
  message: string,
  comments: CommentView[] = [],
  overrides: Partial<PostView> = {},
): PostView {
  return {
    id,
    caseId: 'TimeLineBoard-2026-12-29',
    binderId: 'TimeLine-2026-12-29T03:05:59.123',
    authorId: author.authorId,
    author,
    message,
    commentsEnabled: true,
    createdAtMs: 100,
    likeCount: 0,
    likedByMe: false,
    comments,
    ...overrides,
  };
}

function feed(posts: PostView[]): FeedView {
  return { generatedAtMs: 200, days: 14, posts };
}

// 4a. duplicates 0 + no loss
const alice = profile('author-a', 'Alice', '@alice', 'hash-a');
const bob = profile('author-b', 'Bob', '@bob', 'hash-b');
const duplicateFeed = feed([
  post('p1', alice, 'hello', [
    comment('c1', 'p1', bob, 'reply one'),
    comment('c2', 'p1', alice, 'reply two'),
  ], { likeCount: 3, likedByMe: true }),
  post('p1', alice, 'duplicate copy', [comment('c1', 'p1', bob, 'dup reply')], {
    likeCount: 99,
    likedByMe: false,
  }),
  post('p2', bob, 'world', [comment('c3', 'p2', alice, 'reply three')], {
    likeCount: 1,
  }),
]);
const mappedDup = mapNakamaFeed(duplicateFeed);
check(
  'invariant: no duplicate posts after mapping',
  mappedDup.posts.length === 2 &&
    new Set(mappedDup.posts.map((p) => p.id)).size === 2,
  `posts=${mappedDup.posts.map((p) => p.id).join(',')}`,
);
check(
  'invariant: no duplicate comments after mapping',
  mappedDup.comments.length === 3 &&
    new Set(mappedDup.comments.map((c) => c.id)).size === 3,
  `comments=${mappedDup.comments.map((c) => c.id).join(',')}`,
);
check(
  'invariant: no duplicate liked ids',
  mappedDup.likedIds.length === 1 && mappedDup.likedIds[0] === 'p1',
  `likedIds=${mappedDup.likedIds.join(',')}`,
);
check(
  'invariant: no loss of distinct posts/comments/likes/likeCounts',
  ['p1', 'p2'].every((id) => mappedDup.posts.some((p) => p.id === id)) &&
    ['c1', 'c2', 'c3'].every((id) => mappedDup.comments.some((c) => c.id === id)) &&
    mappedDup.likeCounts.p1 === 3 &&
    mappedDup.likeCounts.p2 === 1,
  JSON.stringify(mappedDup.likeCounts),
);

// 4b. zero placeholder pseudonyms (both name and handle variants)
const placeholderName = profile('author-placeholder', 'Kitsune-A9K2', '@alice', 'hash-p');
const placeholderHandle = profile('author-placeholder2', 'Alice', '@kitsune_a9k2', 'hash-p2');
const placeholderFeed = feed([
  post('ph1', placeholderName, 'post one'),
  post('ph2', placeholderHandle, 'post two'),
]);
const mappedPlaceholder = mapNakamaFeed(placeholderFeed);
check(
  'invariant: placeholder display name never leaks into the feed',
  !/kitsune-/i.test(JSON.stringify(mappedPlaceholder.posts)),
  JSON.stringify(mappedPlaceholder.posts.map((p) => p.authorName)),
);
check(
  'invariant: placeholder handle never leaks into the feed',
  !/kitsune_/i.test(JSON.stringify(mappedPlaceholder.posts)),
  JSON.stringify(mappedPlaceholder.posts.map((p) => p.authorHandle)),
);
const placeholderAuthor = nakamaProfileAuthor(placeholderName);
check(
  'invariant: placeholder name falls back to the handle (no Kitsune)',
  placeholderAuthor.name === 'alice' && placeholderAuthor.handle === '@alice',
  JSON.stringify(placeholderAuthor),
);

// 4c. 10 successive name / UID / avatar updates keep the latest everywhere
let latestMapped = mapNakamaFeed(feed([]));
for (let i = 1; i <= 10; i += 1) {
  const updated = profile('author-a', `Alice ${i}`, `@alice_${i}`, `hash-${i}`, i);
  const updatedFeed = feed([
    post('p-stable', updated, 'same post id'),
    post('p-second', updated, 'second post'),
  ]);
  latestMapped = mapNakamaFeed(updatedFeed);
  const author = nakamaProfileAuthor(updated);
  check(
    `profile update #${i} maps latest name/handle/avatar hash`,
    latestMapped.posts.every(
      (p) => p.authorName === `Alice ${i}` && p.authorHandle === `@alice_${i}`,
    ) &&
      latestMapped.avatarHashes.includes(`hash-${i}`) &&
      !latestMapped.avatarHashes.includes(`hash-${i - 1}`) &&
      author.name === `Alice ${i}` &&
      author.handle === `@alice_${i}`,
    JSON.stringify({
      posts: latestMapped.posts.map((p) => [p.authorName, p.authorHandle]),
      hashes: latestMapped.avatarHashes,
    }),
  );
}
const finalJson = JSON.stringify(latestMapped);
check(
  'invariant: after 10 updates only the latest identity appears',
  finalJson.includes('Alice 10') &&
    finalJson.includes('@alice_10') &&
    finalJson.includes('hash-10') &&
    !finalJson.includes('Alice 9') &&
    !finalJson.includes('@alice_9'),
);

// 4d. Master physical drop: deleted rows never resurrect, profile stays intact
const beforeDrop = feed([
  post('p-drop', alice, 'to be deleted', [
    comment('c-drop', 'p-drop', bob, 'child reply'),
  ], { likeCount: 5, likedByMe: true }),
  post('p-keep', bob, 'keep me', [comment('c-keep', 'p-keep', alice, 'keep reply')], {
    likeCount: 2,
  }),
]);
const afterDrop = feed(beforeDrop.posts.filter((p) => p.id !== 'p-drop'));
const mappedBefore = mapNakamaFeed(beforeDrop);
const mappedAfterDrop = mapNakamaFeed(afterDrop);
check(
  'invariant: Master drop removes target post + its comments + likes',
  mappedBefore.posts.some((p) => p.id === 'p-drop') &&
    mappedAfterDrop.posts.every((p) => p.id !== 'p-drop') &&
    mappedAfterDrop.comments.every((c) => c.id !== 'c-drop') &&
    mappedAfterDrop.likedIds.every((id) => id !== 'p-drop'),
);
check(
  'invariant: a physically dropped id never reappears from the surviving feed',
  !JSON.stringify(mappedAfterDrop).includes('p-drop') &&
    !JSON.stringify(mappedAfterDrop).includes('c-drop'),
);
check(
  'invariant: surviving author profile is intact after Master drop',
  mappedAfterDrop.posts.some(
    (p) =>
      p.id === 'p-keep' &&
      p.authorName === 'Bob' &&
      p.authorHandle === '@bob' &&
      p.avatar === getCachedNakamaAvatar('hash-b'),
  ),
);

/** Extract one Rust function body by brace matching (comments included). */
function rustFunctionBody(source: string, fnName: string): string {
  const start = source.search(
    new RegExp(`(?:pub\\s+)?(?:async\\s+)?fn\\s+${fnName}\\s*[^{]*\\{`),
  );
  if (start < 0) return '';
  const open = source.indexOf('{', start);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return '';
}

for (const fnName of [
  'history_drop_orders',
  'collect_drop_orders_for_target',
  'master_drop_file',
]) {
  const body = rustFunctionBody(serviceRs, fnName);
  check(
    `Rust ${fnName} never targets profile.core`,
    body.length > 0 &&
      !body.includes('profile_core_id') &&
      !body.includes('KIND_PROFILE_CORE'),
  );
}
const historyDropBody = rustFunctionBody(serviceRs, 'history_drop_orders');
check(
  'Rust history_drop_orders pairs post/comment/like targets with their nested profile histories',
  [
    'KIND_TIMELINE_POST',
    'KIND_TIMELINE_COMMENT',
    'KIND_TIMELINE_LIKE',
    'profile_post_history_id',
    'profile_comment_history_id',
    'profile_like_history_id',
  ].every((token) => historyDropBody.includes(token)),
);
const collectDropBody = rustFunctionBody(serviceRs, 'collect_drop_orders_for_target');
check(
  'Rust collect_drop_orders_for_target walks comment/like children and history ids',
  [
    'history_drop_orders(',
    'KIND_TIMELINE_COMMENT',
    'KIND_TIMELINE_LIKE',
    'profile_comment_history_id',
    'profile_like_history_id',
  ].every((token) => collectDropBody.includes(token)),
);
const masterDropFileBody = rustFunctionBody(serviceRs, 'master_drop_file');
check(
  'Rust master_drop_file collects drop orders and issues MasterControl',
  masterDropFileBody.includes('collect_drop_orders_for_target') &&
    masterDropFileBody.includes('issue_master_drop'),
);

// 4f. Event-name + scope + avatarWebp shape parity with Rust
const rustEventUpdated = /pub const EVENT_UPDATED:\s*&str\s*=\s*"([^"]+)"/.exec(
  libRs,
)?.[1];
const rustEventMasterDrop =
  /pub const EVENT_MASTER_DROP:\s*&str\s*=\s*"([^"]+)"/.exec(libRs)?.[1];
const tsEventUpdated = /export const NAKAMA_EVENT_UPDATED\s*=\s*'([^']+)'/.exec(
  clientTs,
)?.[1];
const tsEventMasterDrop =
  /export const NAKAMA_EVENT_MASTER_DROP\s*=\s*'([^']+)'/.exec(clientTs)?.[1];
check(
  'event name entei-nakama:updated matches lib.rs EVENT_UPDATED',
  rustEventUpdated !== undefined && rustEventUpdated === tsEventUpdated,
  `Rust=${rustEventUpdated} TS=${tsEventUpdated}`,
);
check(
  'event name entei-nakama:master-drop matches lib.rs EVENT_MASTER_DROP',
  rustEventMasterDrop !== undefined &&
    rustEventMasterDrop === tsEventMasterDrop,
  `Rust=${rustEventMasterDrop} TS=${tsEventMasterDrop}`,
);
const masterDropCommandBody = rustFunctionBody(libRs, 'nakama_master_drop');
check(
  'nakama_master_drop handles all three scopes file/binder/author in Rust',
  ['file', 'binder', 'author'].every((scope) =>
    masterDropCommandBody.includes(`"${scope}" =>`),
  ),
);
check(
  'TS NakamaMasterDropArgs scope is the exact file|binder|author union',
  /interface NakamaMasterDropArgs[\s\S]*?scope:\s*'file'\s*\|\s*'binder'\s*\|\s*'author'/.test(
    clientTs,
  ),
);
check(
  'Rust nakama_publish_profile avatarWebp arg is Option<Vec<u8>>',
  /avatar_webp:\s*Option<Vec<u8>>/.test(libRs),
);
check(
  'TS NakamaPublishProfileArgs avatarWebp is optional number[]',
  /interface NakamaPublishProfileArgs[\s\S]*?avatarWebp\?:\s*number\[\]/.test(
    clientTs,
  ),
);

// 4e. Version up/down compatibility
const productionSchema = schemaRs.split('#[cfg(test)]')[0] ?? schemaRs;
const productionSchemaCode = productionSchema.replace(/\/\/[^\n]*/g, '');
check(
  'Rust validator passes unknown future kinds through losslessly',
  /Unknown future kinds pass through untouched[\s\S]*?_ => Ok\(\(\)\)/.test(
    productionSchema,
  ),
);
check(
  'Rust validator does not reject newer schema_version values',
  !/schema_version\s*(?:>|>=|<|<=|==|!=)/.test(productionSchemaCode),
);
const v2Published: PublishedFileView = {
  id: 'future-1',
  schemaVersion: 2,
  caseId: 'TimeLineBoard-2026-12-29',
  binderId: null,
  kind: 'entei.timeline.post',
  policy: 'immutable',
  authorId: 'author-a',
  parentId: null,
  createdAtMs: 100,
  version: 1,
  body: { message: 'future body', comments_enabled: false, extra: { poll: ['a'] } },
  blobHash: null,
};
const mappedV2Post = timelinePostFromPublished(
  v2Published,
  { name: 'Alice', handle: '@alice', avatar: '', authorId: 'author-a' },
  true,
);
check(
  'v2 PublishedFileView maps down to the current TimelinePost shape',
  mappedV2Post.id === 'future-1' &&
    mappedV2Post.message === 'future body' &&
    mappedV2Post.commentsEnabled === false &&
    !('schemaVersion' in mappedV2Post),
);
const unknownFieldFeed = {
  generatedAtMs: 1,
  days: 14,
  futureTopLevel: { ignored: true },
  posts: [
    {
      ...post('p-future', alice, 'future message'),
      schemaVersion: 7,
      futureField: 'kept-losslessly-in-contract',
    },
  ],
} as unknown as FeedView;
const mappedUnknown = mapNakamaFeed(unknownFieldFeed);
check(
  'feed mapping tolerates unknown future fields without loss',
  mappedUnknown.posts.length === 1 &&
    mappedUnknown.posts[0]!.message === 'future message',
);

/* ------------------------------------------------------------------------ */
/* 5. Build gate wiring                                                      */
/* ------------------------------------------------------------------------ */

const verifyScript = packageJson.scripts?.['verify:nakama-invariants'] ?? '';
const buildScript = packageJson.scripts?.build ?? '';
check(
  'package.json exposes verify:nakama-invariants',
  verifyScript.includes('verify-nakama-invariants.ts'),
  verifyScript,
);
check(
  'build script starts with verify:nakama-invariants gate',
  buildScript.startsWith('bun run verify:nakama-invariants &&'),
  buildScript,
);

/* ------------------------------------------------------------------------ */
/* Result                                                                    */
/* ------------------------------------------------------------------------ */

if (failures.length > 0) {
  console.error(
    `[nakama-invariants] FAIL — ${failures.length} violation(s) in ${checks} checks:`,
  );
  for (const failure of failures) {
    console.error(`  ✗ ${failure}`);
  }
  process.exit(1);
}
console.log(`[nakama-invariants] OK — ${checks} checks passed.`);
process.exit(0);
