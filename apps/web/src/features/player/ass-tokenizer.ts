/**
 * ASS override-block tokenizer — shared by the DATA layer (`subtitle-reader.ts`)
 * and the DISPLAY layer (`subtitle-style.ts`).
 * ---------------------------------------------------------------------------
 * WHY a shared module: both layers used to carry their own regex and drifted.
 * The display layer skipped `\{` escapes with a negative lookbehind while the
 * reader stripped them as tag openers, so the mined Anki text and the text on
 * screen disagreed for the same cue. Both layers now consume this ONE
 * tokenizer, and a `\{` / `\}` escape is unescaped to a literal `{` / `}` in
 * both.
 *
 * Rules (ASS spec):
 * - `\{` / `\}` are ESCAPED literal braces → they reach the text as `{` / `}`.
 * - A `{` that is not escaped opens an override block that runs to its
 *   MATCHING `}`. Nested braces are balanced, so the malformed
 *   `{\an8{foo}}本文` discards the WHOLE block instead of leaving a
 *   `{\an8}本文` fragment on screen. A block that turns out to be nested is
 *   emitted with `discard: true`, so no consumer interprets ANY tag inside it
 *   (`{\an8{foo}\b1}X` must apply neither `\an8` nor `\b1`).
 * - An unterminated `{` (no matching `}`) is NOT a tag: releases use a bare
 *   `{` as literal text, so it stays visible rather than eating the line.
 * --------------------------------------------------------------------------- */

/** One token of an ASS text/override stream. */
export type AssToken =
  | { type: 'text'; text: string }
  | {
      type: 'tag';
      body: string;
      /**
       * TRUE when the block contained a NESTED `{`. A nested block is malformed
       * (`{\an8{foo}\b1}`): no reader can tell which inner braces the author
       * meant as tags, so the WHOLE block is discarded — consumers must ignore
       * `body` entirely instead of interpreting the tags around the nesting
       * (`\an8` would be lost while `\b1` still reached the text).
       */
      discard?: true;
    };

/**
 * Split an ASS raw text into literal-text tokens and override-block tokens.
 * Pure: the input string is never mutated and no text is dropped except the
 * `{...}` block delimiters themselves.
 */
export function tokenizeAssText(rawText: string): AssToken[] {
  const tokens: AssToken[] = [];
  let text = '';
  let index = 0;

  const pushText = () => {
    if (text.length === 0) return;
    tokens.push({ type: 'text', text });
    text = '';
  };

  while (index < rawText.length) {
    const char = rawText[index]!;

    // Escaped literal brace: consume both chars, emit the brace.
    if (char === '\\') {
      const next = rawText[index + 1];
      if (next === '{' || next === '}') {
        text += next;
        index += 2;
        continue;
      }
      text += char;
      index += 1;
      continue;
    }

    if (char !== '{') {
      text += char;
      index += 1;
      continue;
    }

    // Walk to the matching `}`, balancing nested braces and skipping escapes.
    let depth = 1;
    let close = -1;
    let nested = false;
    for (let scan = index + 1; scan < rawText.length; scan += 1) {
      const c = rawText[scan]!;
      if (c === '\\' && (rawText[scan + 1] === '{' || rawText[scan + 1] === '}')) {
        scan += 1;
        continue;
      }
      if (c === '{') {
        // A brace INSIDE an override block is malformed: flag the token so the
        // consumers drop the whole block (see {@link AssToken}).
        nested = true;
        depth += 1;
      } else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          close = scan;
          break;
        }
      }
    }

    // Unterminated block → the `{` was literal text after all.
    if (close === -1) {
      text += char;
      index += 1;
      continue;
    }

    pushText();
    const body = rawText.slice(index + 1, close);
    tokens.push(
      nested ? { type: 'tag', body, discard: true } : { type: 'tag', body },
    );
    index = close + 1;
  }

  pushText();
  return tokens;
}

/**
 * Split one override block body into individual tags.
 * Tags are separated by a leading backslash (`\an8\fs24`). A backslash inside
 * parentheses belongs to the enclosing tag (`\t(\c&HFF0000&)`, `\move(...)`),
 * so the split ignores it — otherwise a colour inside a transform would be
 * applied unconditionally.
 */
export function splitAssTagList(body: string): string[] {
  const tags: string[] = [];
  let depth = 0;
  let current = '';

  for (const char of body) {
    if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    if (char === '\\' && depth === 0) {
      tags.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  tags.push(current);

  return tags.filter((tag) => tag.length > 0);
}
