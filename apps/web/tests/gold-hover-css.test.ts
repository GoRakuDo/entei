/**
 * Static contract test for the shared gold hover/focus rule set
 * (choice ToggleGroups, Select/Combobox triggers, text fields).
 * ---------------------------------------------------------------------------
 * Approved behaviour: all three families light their value text AND any Lucide
 * icon inside with --entei-status-locked —
 *   - ToggleGroup items: gold on hover AND while latched on (data-state="on"),
 *     because a latched item is the current mode, not just a hovered one.
 *   - Select triggers and the language Combobox: gold on hover, chevron
 *     included (shadcn mutes the chevron through a utility class).
 *   - Inputs / textareas: gold on hover and focus; placeholders keep their
 *     muted tone (`color` on the element never reaches ::placeholder).
 *
 * The rules must live in ONE unlayered place with explicit element/attribute
 * selectors: settings-shared.css is imported before `@import 'tailwindcss'`, and
 * player.css / settings.css / profile.css load after global.css, so a
 * single-class or `:where()` rule loses to their base `color` declarations.
 *
 * Regression pins below:
 *   - player.css / settings-shared.css used to repaint hovered and latched
 *     ToggleGroup items --entei-text-secondary, which beat the shared rule by
 *     source order (player.css loads after global.css).
 *   - The old "mirror" copies of the toggle block must not drift back to
 *     text-secondary.
 *   - Non-text input types keep their own treatment (range/checkbox/radio/
 *     colour/file/button).
 *
 * Pixel appearance is verified in the rendered browser; this test only pins the
 * selector/declaration/cascade contract against regressions.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const stylesDir = resolve(process.cwd(), 'src/styles');
const readStyles = (name: string) =>
  readFileSync(resolve(stylesDir, name), 'utf8');

const globalCss = readStyles('global.css');
const playerCss = readStyles('player.css');
const settingsSharedCss = readStyles('settings-shared.css');

const GOLD = 'color: var(--entei-status-locked)';

const TOGGLE_HOVER =
  "[data-slot='toggle-group'] button:hover:not(:disabled)";
const TOGGLE_ITEM_HOVER =
  "[data-slot='toggle-group'] [data-slot='toggle-group-item']:hover:not(:disabled)";
const TOGGLE_ON_RESTING = "[data-slot='toggle-group'] button[data-state='on']";
const SELECT_TRIGGER_HOVER = "[data-slot='select-trigger']:hover:not(:disabled)";
const FIELD_HOVER = "input:hover:not([type='range'])";
const TEXTAREA_HOVER = 'textarea:hover:not(:disabled)';
const FIELD_FOCUS = 'input:is(:focus, :focus-visible):where(';

/** Declaration body of the rule whose selector list starts with `selector`. */
function block(css: string, selector: string): string {
  const start = css.indexOf(selector);
  expect(start, `rule starting at ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  expect(close, `closing brace for ${selector}`).toBeGreaterThan(open);
  return css.slice(open + 1, close).trim().replace(/;$/, '');
}

/** Whole rule — selector list plus declarations — starting at `selector`. */
function rule(css: string, selector: string): string {
  const start = css.indexOf(selector);
  expect(start, `rule starting at ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start) + 1);
}

describe('gold hover for buttongroups, comboboxes and text fields', () => {
  it('hovered ToggleGroup items paint label and icon gold', () => {
    const rules = [
      `${TOGGLE_HOVER},\n${TOGGLE_ITEM_HOVER}`,
      `${TOGGLE_HOVER} svg,\n${TOGGLE_ITEM_HOVER} svg`,
    ];
    for (const selector of rules) {
      expect(block(globalCss, selector), selector).toContain(GOLD);
    }
  });

  it('active ToggleGroup items stay text-secondary when resting and go gold only on hover', () => {
    // Resting active item must NOT be gold: it stays text-secondary
    expect(globalCss).not.toContain(`${TOGGLE_ON_RESTING},`);
    for (const [name, css] of [
      ['player.css', playerCss],
      ['settings-shared.css', settingsSharedCss],
    ] as const) {
      const resting = block(css, `${TOGGLE_ON_RESTING} {`);
      expect(resting, `${name} resting active`).toContain('--entei-text-secondary');
      expect(resting, `${name} resting active`).not.toContain('--entei-status-locked');

      const hovered = block(css, `${TOGGLE_ON_RESTING}:hover:not(:disabled) {`);
      expect(hovered, `${name} hovered active`).toContain('--entei-status-locked');
    }
  });

  it('item selectors stay scoped under the group root to outrank class rules', () => {
    // settings.css declares `.entei-module-input-card .entei-choice-group
    // [data-slot='toggle-group-item']` (and its svg) in --entei-text-secondary
    // and loads after global.css: a bare item selector would tie with it and
    // lose on source order, so every item selector carries the group root.
    for (const selector of [
      TOGGLE_ITEM_HOVER,
      `${TOGGLE_ITEM_HOVER} svg`,
    ]) {
      expect(selector.startsWith("[data-slot='toggle-group'] "), selector).toBe(
        true,
      );
    }
  });

  it('no later-loaded toggle rule repaints hover back to secondary', () => {
    for (const [name, css] of [
      ['player.css', playerCss],
      ['settings-shared.css', settingsSharedCss],
    ] as const) {
      for (const selector of [
        "[data-slot='toggle-group'] button[data-state='off']:hover:not(:disabled) {",
        `${TOGGLE_ON_RESTING}:hover:not(:disabled) {`,
      ]) {
        if (!css.includes(selector)) continue;
        const rule = block(css, selector);
        expect(rule, `${name} ${selector}`).toContain('--entei-status-locked');
        expect(rule, `${name} ${selector}`).not.toContain(
          '--entei-text-secondary',
        );
      }
    }
  });

  it('Select triggers and the Combobox chevron go gold on hover', () => {
    expect(block(globalCss, `${SELECT_TRIGGER_HOVER} {`)).toContain(GOLD);
    const iconRule = rule(
      globalCss,
      `${SELECT_TRIGGER_HOVER} svg,\n.entei-combobox-trigger:hover svg`,
    );
    expect(iconRule.startsWith(`${SELECT_TRIGGER_HOVER} svg,`)).toBe(true);
    expect(iconRule).toContain('.entei-combobox-trigger:hover svg');
    expect(iconRule).toContain(GOLD);
    expect(block(globalCss, '.entei-combobox-trigger:hover svg')).toContain(
      GOLD,
    );
  });

  it('inputs and textareas go gold on hover and focus, non-text types exempt', () => {
    // Hover rule: pointer-only, carries the full :not() chain, no :focus in it.
    const fieldRule = rule(globalCss, FIELD_HOVER);
    expect(fieldRule).toContain(GOLD);
    expect(fieldRule).not.toContain(':focus');
    expect(rule(globalCss, TEXTAREA_HOVER)).toContain(GOLD);

    for (const type of ['range', 'checkbox', 'radio', 'color', 'file']) {
      expect(fieldRule, `excludes input[type=${type}]`).toContain(
        `:not([type='${type}'])`,
      );
    }
    expect(fieldRule).toContain(':not(:disabled)');

    // Focus rule: the single focus-gold source, trimmed with :where() to (0,1,1).
    const focusRule = rule(globalCss, FIELD_FOCUS);
    expect(focusRule).toContain(GOLD);
    expect(focusRule).toContain(
      ":where(:not([type='range']):not([type='checkbox']):not([type='radio']):not([type='color']):not([type='file']):not([type='button']):not([type='submit']):not(:disabled)),",
    );
    expect(focusRule).toContain('textarea:is(:focus, :focus-visible):where(:not(:disabled))');
    expect(globalCss).not.toMatch(/::placeholder\s*\{[^}]*status-locked/s);
  });

  it('switch (toggle) thumb uses surface-elevated fill with no hover gold and text-secondary checked track', () => {
    const switchThumbRule = block(
      globalCss,
      "[data-slot='switch-thumb']",
    );
    expect(switchThumbRule).toContain('background-color: var(--entei-surface-elevated)');
    expect(globalCss).not.toContain("[data-slot='switch-thumb']:hover");

    const switchCheckedRule = block(
      globalCss,
      "[data-slot='switch'][data-state='checked']",
    );
    expect(switchCheckedRule).toContain('background-color: var(--entei-text-secondary)');
  });

  it('the shared rule set stays OKLCH-token only (rule #1621)', () => {
    const rules = [
      `${TOGGLE_HOVER},\n${TOGGLE_ITEM_HOVER}`,
      `${TOGGLE_HOVER} svg,\n${TOGGLE_ITEM_HOVER} svg`,
      `${SELECT_TRIGGER_HOVER} {`,
      FIELD_HOVER,
      TEXTAREA_HOVER,
      FIELD_FOCUS,
    ].map((selector) => block(globalCss, selector).trim());
    for (const declarations of rules) {
      expect(declarations).toBe(GOLD);
    }
  });

  it('the shared rule set outranks later single-class base colours', () => {
    // Unlayered source order: settings-shared.css (imported at the top of
    // global.css) → global.css → player.css / settings.css / profile.css.
    // The hover rule carries element + :hover + attribute chain specificity;
    // the focus rule intentionally stays low-specificity (0,1,1) via :where()
    // so a single page-level class (onboarding's input :focus) can outrank it.
    const fieldRuleText = rule(globalCss, FIELD_HOVER);
    expect(
      fieldRuleText.startsWith("input:hover:not([type='range'])"),
    ).toBe(true);
    const focusRuleText = rule(globalCss, FIELD_FOCUS);
    expect(
      focusRuleText.startsWith(
        'input:is(:focus, :focus-visible):where(',
      ),
    ).toBe(true);
    expect(globalCss).not.toContain(':where(input, textarea):is(:hover');
    const tailwindImport = globalCss.indexOf("@import 'tailwindcss'");
    const goldRules = globalCss.indexOf('GOLD HOVER FOR CHOICE GROUPS');
    expect(tailwindImport).toBeGreaterThanOrEqual(0);
    expect(goldRules).toBeGreaterThan(tailwindImport);
  });
});

/**
 * Gold hover GLOW for the three chrome icon families the user pointed at
 * (title-bar history arrows + nav entries, player top-right icons, player
 * bottom control icons) — all of them now share the single
 * `--entei-gold-glow` token with the existing subtitle-cue Mine button.
 *
 * Pinned contract:
 *   - tokens.css owns the glow, in OKLCH-token terms only (rule #1621).
 *   - `.entei-subtitle-cue-mine:hover` consumes the token (its literal
 *     drop-shadow used to be the single copy).
 *   - The glow sits on the child SVG, never on the button: `filter` paints its
 *     shadow around the element's whole painted box, so on the button it drew a
 *     yellow halo around the hover BACKGROUND BOX instead of lighting the icon
 *     (user report, 2026-11). `color: var(--entei-status-locked)` stays on the
 *     button and reaches the glyph through `currentColor`.
 *   - `filter` is part of the SVG's transition so the glow fades instead of
 *     snapping.
 *   - The glow is hover-gated for desktop pointers ONLY: the plain
 *     `:hover` blocks must stay filter-free, and the glowing declaration must
 *     live inside `(hover: hover)` (rule #2695: no sticky tap-glare).
 */
describe('gold hover glow (title bar + player controls)', () => {
  const tokensCss = readStyles('tokens.css');
  const titleBarSource = readFileSync(
    resolve(process.cwd(), 'src/components/layout/TitleBar.astro'),
    'utf8',
  );
  const GOLD_GLOW = 'var(--entei-gold-glow)';

  it('tokens.css defines the shared glow token', () => {
    expect(tokensCss).toContain(
      '--entei-gold-glow: drop-shadow(0 0 6px var(--entei-status-locked));',
    );
    // No literal drop-shadow may be duplicated outside the token definition.
    expect(tokensCss.split('drop-shadow(0 0 6px').length - 1).toBe(1);
  });

  it('the subtitle cue Mine hover consumes the token', () => {
    const mine = block(playerCss, '.entei-subtitle-cue-mine:hover {');
    expect(mine).toContain(`filter: ${GOLD_GLOW}`);
    expect(mine).not.toContain('drop-shadow');
    expect(mine).toContain('color: var(--entei-status-locked)');
  });

  it('player control ICONS glow on desktop hover while the button box stays dark', () => {
    // The filter must live on the glyph: on the button it outlined the hover
    // background box instead of lighting the icon (user report 2026-11).
    expect(block(playerCss, '.entei-controls-btn {')).not.toContain('filter');
    expect(block(playerCss, '.entei-controls-btn > svg {')).toContain(
      'filter var(--entei-duration-fast) var(--entei-ease-productive)',
    );
    // The ungated :hover block stays colour/background only.
    expect(block(playerCss, '.entei-controls-btn:hover {')).not.toContain(
      'filter:',
    );
    // No rule may put the glow back onto the button element itself.
    expect(playerCss).not.toContain(
      '.entei-controls-btn:hover:not(:disabled) {',
    );
    expect(playerCss).not.toContain(
      '.entei-controls-btn:hover:not(:disabled),',
    );
    // The glowing counterpart is hover-gated. It applies even when disabled
    // so a disabled Mine button still lights its gold glyph on hover.
    const gated = rule(
      playerCss,
      '.entei-controls-btn:hover > svg {',
    );
    expect(gated).toContain(`filter: ${GOLD_GLOW}`);
    const gate = playerCss.lastIndexOf(
      '@media (hover: hover) and (min-width: 768px)',
      playerCss.indexOf('.entei-controls-btn:hover > svg'),
    );
    expect(gate).toBeGreaterThanOrEqual(0);
  });

  it('title bar arrows and nav entries glow on the ICON, on hover only', () => {
    // filter (and its transition) live on the glyph — never on the button box.
    expect(block(titleBarSource, '.entei-titlebar-btn {')).not.toContain(
      'filter',
    );
    expect(block(titleBarSource, '.entei-titlebar-btn > svg {')).toContain(
      'filter var(--entei-duration-fast) var(--entei-ease-productive)',
    );
    const triggerBlock = block(
      titleBarSource,
      ':global(.entei-titlebar-nav .entei-nav-tools-trigger) {',
    );
    expect(triggerBlock).not.toContain('filter');
    expect(
      block(
        titleBarSource,
        ':global(.entei-titlebar-nav .entei-nav-tools-trigger > svg) {',
      ),
    ).toContain('filter var(--entei-duration-fast) var(--entei-ease-productive)');

    // Neither hover block may carry the filter itself…
    const arrowHover = block(titleBarSource, '.entei-titlebar-btn:hover {');
    expect(arrowHover).not.toContain('filter:');
    expect(
      block(
        titleBarSource,
        ':global(.entei-titlebar-nav .entei-nav-tools-trigger:hover) {',
      ),
    ).not.toContain('filter:');

    // …it lives in an `(hover: hover)` block for both, on the SVG only.
    const glowStart = titleBarSource.indexOf('@media (hover: hover) {');
    expect(glowStart).toBeGreaterThanOrEqual(0);
    const glowBlock = titleBarSource.slice(
      glowStart,
      titleBarSource.indexOf('\n    }\n', glowStart),
    );
    expect(glowBlock).toContain(`filter: ${GOLD_GLOW}`);
    expect(glowBlock).toContain('.entei-titlebar-btn:hover > svg');
    expect(glowBlock).toContain('entei-nav-tools-trigger:hover > svg');
    // …and the button/trigger elements themselves stay glow-free.
    expect(glowBlock).not.toContain('.entei-titlebar-btn:hover {');
    expect(glowBlock).not.toContain('entei-nav-tools-trigger:hover) {');
  });
});
