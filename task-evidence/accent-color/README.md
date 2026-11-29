# Blue accent - before/after evidence

Task: replace the brass (yellow) accent with the picked blue, option A (`#6ea8fe`).

Captured in Chrome at 1440x900 from a static harness, not a running server.
The harness is the chrome bar, conversation panel, and composer markup from `createChromeHtml`, styled with the real `src/chrome.css`, with the panel width stored at 520px and a composer draft filled in, the same state as the option shots.
BEFORE uses `src/chrome.css` from the base commit.
The chrome is dark-only, so there are no light-theme shots.

## Screenshots

- `before.png` - the base commit: brass accent.
- `after.png` - this change. It differs from the approved option A shot (`accent-A-blue.png`) by one pixel with a channel delta of 1.
- `states-before.png` / `states-after.png` - the same page with the layout-warnings button, the Revisions count, and the persistent send hint shown, so the accent's dark companion tints are visible too.

## Contrast

- Accent ink `#081426` on accent `#6ea8fe`: 7.64:1 (WCAG AAA for normal text).
- Accent ink on hover `#93bdff`: 9.63:1.
- Accent `#6ea8fe` as text on the panel `#11141a`: 7.64:1.
