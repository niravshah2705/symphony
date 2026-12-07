/* Recipes, not a framework: one string per control kind so the surface ladder,
   the eight states and the focus ring are written once and cannot drift
   between the rail, the sub-header, the composer and the popovers. */

// The only filled recipe on the screen. Everything else is an edge, a tint or
// a word, which is what keeps one primary button primary.
export const btnPrimary =
  'inline-flex items-center justify-center gap-gutter-xs h-8 px-gutter-md rounded-sm keycap whitespace-nowrap ' +
  'bg-primary text-on-primary font-label text-label-lg ' +
  'hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none disabled:hover:brightness-100 ' +
  'transition-[transform,box-shadow,filter] duration-micro ease-out select-none cursor-pointer';

// A control with a real edge and a keycap under it: the actions that are not
// the one primary action.
export const btnSecondary =
  'inline-flex items-center justify-center gap-gutter-xs h-8 px-gutter-md rounded-sm keycap whitespace-nowrap ' +
  'bg-surface-container-low border border-outline text-on-surface font-label text-label-lg ' +
  'hover:bg-surface-container-high disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none disabled:hover:bg-surface-container-low ' +
  'transition-[transform,box-shadow,background-color] duration-micro ease-out select-none cursor-pointer';

// A word that is a button: no edge, no fill until you are on it. Used for the
// rail rows, the command list and the capability facts.
export const btnQuiet =
  'hit inline-flex items-center gap-gutter-xs rounded-sm px-gutter-sm min-h-8 whitespace-nowrap ' +
  'font-label text-label-lg text-on-surface-variant text-left ' +
  'hover:bg-surface-container hover:text-on-surface active:bg-surface-container-high ' +
  'disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-on-surface-variant ' +
  'transition-colors duration-micro ease-out cursor-pointer';

// Destructive reads as ink and edge, never as a fill, so it cannot be mistaken
// for the primary action sitting beside it.
export const btnDanger =
  'inline-flex items-center justify-center gap-gutter-xs h-8 px-gutter-md rounded-sm keycap whitespace-nowrap ' +
  'bg-transparent border border-error text-error font-label text-label-lg ' +
  'hover:bg-error-container hover:text-on-error-container disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none disabled:hover:bg-transparent disabled:hover:text-error ' +
  'transition-[transform,box-shadow,background-color,color] duration-micro ease-out cursor-pointer';

// Icon-only control: 32px on screen, 44px of target.
export const btnSquare =
  'hit inline-flex items-center justify-center w-8 h-8 rounded-sm keycap ' +
  'bg-surface-container-low border border-outline text-on-surface-variant ' +
  'hover:bg-surface-container-high hover:text-on-surface active:bg-surface-container-highest ' +
  'disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none disabled:hover:bg-surface-container-low disabled:hover:text-on-surface-variant ' +
  'transition-[transform,box-shadow,background-color,color] duration-micro ease-out cursor-pointer';

// The pressed state of a toggle that stays on: a tint and an edge, not a fill.
export const btnPressed =
  'bg-secondary-container/40 border-cobalt-accent text-on-surface';

// Fields: the edge is --c-outline (3:1 on both papers), not the decorative
// variant that made the select and the composer unreadable as boxes.
export const field =
  'h-8 rounded-sm bg-surface-container-lowest border border-outline px-gutter-sm ' +
  'font-label text-label-lg text-on-surface ' +
  'disabled:opacity-50 disabled:cursor-not-allowed ' +
  'transition-colors duration-micro ease-out';

// A floating surface: raised one step above the canvas and lifted by the
// panel shadow, which in dark resolves to a hairline.
export const panel =
  'rounded-lg bg-surface-container-high shadow-panel p-gutter-sm';

export const th =
  'text-left font-label text-label-sm text-on-surface-variant font-medium whitespace-nowrap align-top';

export const td = 'align-top text-on-surface';

// Machine values only: a count, a duration, a token total, a path. Never a
// label, never a sentence.
export const num = 'font-mono text-mono-sm tabular-nums';

export const kbd =
  'inline-flex items-center justify-center min-w-5 px-gutter-xs h-5 rounded-xs keycap ' +
  'bg-surface-container-lowest border border-outline font-mono text-mono-sm text-on-surface';

export const hairline = 'border-outline-variant';
