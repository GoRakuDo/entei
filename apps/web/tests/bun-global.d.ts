/**
 * The `Bun` global — just the sliver this suite touches.
 * ---------------------------------------------------------------------------
 * `@types/bun` is deliberately NOT a dependency here (see bun-test.d.ts for the
 * same reasoning applied to `bun:test`): pulling it in would drag in Bun's
 * non-standard `fetch` typing and a `vi` surface this suite extends elsewhere.
 *
 * The one runtime API a test reaches for is `Bun.Transpiler`, used to strip the
 * TypeScript annotations off a `.astro` component's inline `<script>` so the
 * real production behavior can be executed against a live jsdom DOM.
 */

declare const Bun: {
  Transpiler: new (options: { loader: 'ts' | 'tsx' | 'js' | 'jsx' }) => {
    /** Returns the transformed source directly (not wrapped in an object). */
    transformSync(source: string): string;
  };
};
