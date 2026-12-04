# 0035 — Dark is the default, not a preference the OS gets to make

Date: 2026-12-01
Status: Accepted

## Context

The app shipped both themes from the start, but `getPreferredTheme()` resolved
the first visit by asking `window.matchMedia('(prefers-color-scheme: dark)')`.
That is a sensible default for a document-reading tool and the wrong one for
this product: the intended first impression is the dark interface, and on a
light-themed desktop — which is most of them — a new visitor never saw it. Worse,
a `change` listener kept following the OS while no choice had been stored, so
the theme could flip underneath a reader who had not asked for anything.

The stored choice was already authoritative; only the *unset* case is at issue.

## Decision

1. **`DEFAULT_THEME = 'dark'`**, exported from `ThemeContext`, and
   `getPreferredTheme()` is now `stored ?? DEFAULT_THEME`. The OS preference is
   no longer consulted for colour at all — `matchMedia` still drives reduced
   motion and layout breakpoints, which are different questions.
2. **The `change` listener goes.** While it existed it would have re-applied the
   OS preference on top of a default that deliberately ignores it, so a
   light-themed machine would have turned a fresh session light a moment after
   the first paint. A default that a listener may override is not a default.
3. **The first frame is decided in `index.html`, before any module runs.** A
   small inline script reads the same localStorage key and sets `data-theme` and
   `color-scheme` on `<html>`; a following `<style>` block paints the canvas with
   the `Canvas` system colour. The stylesheet is render-blocking, so the script
   is enough to keep the theme correct at paint time — but on a slow link the
   empty canvas is on screen before the stylesheet lands, and the browser default
   there is white. `Canvas` follows the `color-scheme` the script just set, so no
   theme colour is copied into `index.html`; `index.css` takes over with
   `--bg-color` as soon as it loads.
4. **`html` paints the theme background too**, not just `<body>`: iOS rubber-band
   overscroll and the area below a short page expose the root canvas, which was
   the browser's white regardless of theme.

## Consequences

Anyone who has used the switcher keeps their choice — `localStorage.theme` wins
in all three places that resolve it. A visitor who has never chosen gets dark, on
any OS, and keeps getting it because the provider writes the resolved value back
on mount.

That write is worth naming: after one visit "unset" no longer exists, so changing
`DEFAULT_THEME` later only affects browsers with empty storage. It was already
true before this change and it is the reason the default is easy to move now.

There are now two places that must agree on the default — `DEFAULT_THEME` in
`ThemeContext.tsx` and the literal in the inline script in `index.html` — plus
the storage key `theme`. They are annotated in both files. The cost of the
duplication is one string; the benefit is that the theme is correct on the first
frame instead of one commit later, which is the whole complaint a dark default
tends to produce ("it flashes white before going dark").

Verified in Chrome against the production build: a light-OS context with empty
storage comes up `data-theme="dark"` at commit time and paints at luminance
21.8/255, including with the stylesheet held 2.5 s to expose the pre-CSS canvas;
the switcher flips to light (249/255) and survives a reload; a dark-OS context
and a 390px viewport are dark as well.
