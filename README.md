# LOGSTREAM 50K (Lite) — Zero-Jank Virtualized Terminal

A production-quality, browser-based real-time log monitoring dashboard built with **pure HTML5, CSS3, and vanilla JavaScript (ES6+)**. No frameworks, no build step, no dependencies.

## Project overview

LogStream 50K simulates a high-throughput server log terminal: it loads **50,000** historical logs, then streams **25 new logs per second** while keeping the DOM capped at **60 `.log-row` elements** at all times. The UI stays smooth because rendering is virtualized (math-based windowing), batched to one `requestAnimationFrame` per frame, and backed by a reusable node pool.

## Features

- **50,000-log initial load** (chunked, non-blocking progress bar).
- **Live streaming at 25 logs/sec** (wall-clock catch-up, pause/resume, stress-test mode).
- **True virtual scrolling** with a fixed 60-row DOM budget (hard cap, asserted).
- **Sticky auto-scroll** with genuine user/programmatic scroll distinction and a floating **Jump to Latest** button.
- **Severity filtering** (ALL / INFO / WARN / ERROR / DEBUG) with multi-select toggles.
- **Real-time search** (case-insensitive) across message, service, source, level, and timestamp (display + ISO) with safe `<mark>` highlighting, match count, Next/Prev navigation, regex toggle, invalid-regex handling, and clear.
- **Match navigation** uses the filtered index (`targetScrollTop = filteredIndex * rowHeight`) and preserves the selected match by log id across filter changes.
- **Performance monitor**: Total Logs, Filtered Count, Active DOM Nodes (real `querySelectorAll`), Logs/sec, Total Errors, Total Warnings, Render Time (avg), Last Render Duration, Current Visible Range, Stream Status, FPS, heap, scrollTop, live perf indicator, and an error-rate sparkline (Canvas).
- **Controls**: Pause/Resume, Jump to Latest, Clear Search, Clear Filters, Select All Levels, per-level toggles, Next/Prev Match, Copy Selected Log, Copy Visible Logs, Download filtered logs as TXT/JSON, Toggle timestamps, Toggle line numbers, font size, compact mode, Clear Display (data model intact), Reset Demo, keyboard shortcuts help.
- **Reliability/security**: no `innerHTML` for log data, no `eval`, regex validation, log normalization (malformed/duplicate IDs/timestamps/long messages), cleanup on stop/pagehide.

## Technology stack

- HTML5 (semantic layout, dialog, ARIA labels)
- CSS3 (variables, flex/grid, glassmorphism accents, responsive rules)
- Vanilla JavaScript (ES6+ syntax used sparingly; runs as plain script)
- Native Canvas API (sparkline only)

**No** React/Vue/Angular/Svelte/TypeScript/Tailwind/Bootstrap/jQuery/virtualization libs/external dependencies.

## Folder structure

```text
LogStream-50K/
  index.html      # App markup and UI structure
  style.css       # Theme, layout, terminal styles (CSS variables)
  script.js       # Data engine integration, virtualization, streaming, search, controls
  generator.js    # Log data engine (seeded, replaceable API)
  README.md       # This file
```

## Installation / run locally

1. Download/copy the `LogStream-50K` folder.
2. Open `index.html` directly in a modern browser (Chrome/Edge/Firefox).
   - For the most accurate local behavior, you can also serve it statically:

```bash
# Python
python -m http.server 8080
# then open http://localhost:8080/LogStream-50K/
```

No build, no install.

## Architecture

### Data model
- `logs[]` — the source of truth (historical + streamed). Flat objects only; capped at 200,000 with chunk trimming (oldest removed, counts decremented, seen-id map pruned).
- `view[]` — **references** (not copies) to logs that pass the active severity set and display cutoff. Filtering/search never mutates or copies log objects.
- `counts` — per-level totals maintained incrementally (no rescans per tick).
- `seenIds` — guards duplicate IDs (duplicates are re-assigned a fresh ID, never dropped).

### Rendering pipeline
1. Stream/load appends to `logs`/`view` (data only).
2. A dirty flag is set; `requestAnimationFrame` runs one `runRender()` per frame.
3. `runRender()` reads layout once (`clientHeight`, `scrollTop`), computes the visible window, binds pooled rows, writes spacers/scrollTop (only when needed). No read/write layout thrashing.

### Virtualization algorithm

The viewport contains a full-height spacer plus top/bottom spacers and a single `#rowPool`:

```text
#viewport (scrollable, overflow-anchor: none)
  #fullHeight   height = totalFiltered * rowHeight      <- full dataset scrollbar
    #topSpacer  height = start * rowHeight
    #rowPool    <= 60 reusable .log-row nodes
    #bottomSpacer height = (totalFiltered - end) * rowHeight
```

The pure math (implemented as `getVisibleRange`):

```js
start   = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)
visible = Math.ceil(viewportHeight / rowHeight) + overscan * 2
end     = Math.min(totalCount, start + visible)   // hard-clamped to <= 60
offsetY = start * rowHeight                        // top spacer height
```

`bottomSpacer = (totalCount - end) * rowHeight`. The three heights sum to `totalCount * rowHeight`, so the native scrollbar represents the complete filtered dataset accurately.

## Hard 60 DOM-node guarantee

- A fixed pool of reusable `.log-row` elements is created lazily and **never grows beyond 60** (`MAX_DOM_ROWS = 60`). `ensurePool()` clamps count.
- `planWindow()` budgets rows: visible rows + overscan (default 12) must fit 60. Overscan shrinks first.
- **Zoomed-out / huge viewport case:** if `ceil(viewportHeight / rowHeight)` alone would exceed 60, the engine scales the effective row height up (kept in sync with CSS `--row-h`) so that visible rows + a small overscan fit within 60. The window still covers the whole viewport, so there are no blank gaps — the 60-node cap wins.
- An invariant runs after every render, on pool growth, and at initialization:

```js
console.assert(
  document.querySelectorAll('.log-row').length <= 60,
  'Virtualization DOM limit exceeded'
);
```

The DOM count shown in the UI is measured with `document.querySelectorAll('.log-row').length` (real DOM), not a counter.

## Sticky auto-scroll (how it works)

State: `isPinnedToBottom`, `isProgrammaticScroll` + `expectedProgrammaticTop`, `lastKnownScrollTop`.

- **Programmatic scrolls** (tail pin on new data, Jump to Latest, jump-to-match centering, trim compensation) go through `setScrollTopProgrammatic(y)`. The scroll handler sees the flag/expected position, updates `lastKnownScrollTop`, clears the flag, and **does not change pin state**. This prevents the app's own scrolling from being mistaken for user input.
- **Genuine user intent** is captured on `wheel`, `touchstart/move` (direction-aware), `pointerdown`/scrollbar interaction, and scroll keys. Upward intent detaches immediately (so a same-frame render cannot snap back). The scroll event then confirms position: within 2 rows of bottom => pinned; otherwise detached.
- While pinned, the renderer computes the bottom window and sets `scrollTop` only when it actually changes (once per rAF frame, never per log). While detached, streaming only mutates data + schedules a frame; the viewport position is preserved.
- **Jump to Latest** re-pins, re-enables auto-follow, and schedules a render. The button hides when pinned.

## Filtering and search

- **Filtering:** a severity set (`INFO/DEBUG/WARN/ERROR`) gates `view` construction. ALL selects all; pills support exclusive-then-multi-select toggling. Filtering rebuilds `view` as references (no copies) and is applied identically to historical and incoming logs.
- **Search:** debounced (150ms), case-insensitive, scans message/service/source/level/timestamp (display + ISO). Regex mode uses a validated `RegExp` (`try/catch`, safe fallback + inline error). Matches are stored as **filtered-view indexes**. Highlighting is done with text nodes + `<mark>` (no `innerHTML`).
- **Navigation:** Next/Prev moves through `matches[]` (wrap-around). For the selected match:
  1. take `filteredIndex = matches[currentMatch]` (index in `view`),
  2. map to original via object identity (`logs.indexOf(view[filteredIndex])`) for diagnostics,
  3. compute `targetScrollTop = filteredIndex * rowHeight` (clamped), set scrollTop programmatically,
  4. render; the row is highlighted as current match.
  This uses the filtered index (not the original log index), so it stays correct under any active filter.

## Performance optimizations

- Fixed-size DOM: <= 60 `.log-row` nodes, pooled and reused.
- rAF batching: one render per frame; dirty-flag coalescing.
- O(1) window math (no measuring rows, fixed row height / scaled when required).
- No per-log DOM work: stream appends data; DOM binds only visible rows.
- Incremental counts (errors/warnings/totals) instead of rescanning.
- Cached timestamp strings per log (`_tsText`/`_iso`) for search/highlight.
- No forced sync layout loops; one read phase then writes.
- `contain: strict` on rows; `overflow-anchor: none` on viewport.
- Passive scroll/touch/wheel listeners.
- Bounded memory: 200k log cap + trimming; trimmed IDs removed from duplicate map.

## Security measures

- Log text is rendered with `textContent` / `document.createTextNode` only (no `innerHTML` for untrusted data).
- Search highlight builds DOM nodes (`<mark>` + text nodes), never HTML strings.
- Regex is compiled inside `try/catch`; invalid patterns show an error and do not throw.
- No `eval()`, no unsafe URL handling, no external scripts.
- Log objects are normalized/validated (types, missing fields, max message length, duplicate IDs).

## Testing instructions

Manual checks (DevTools console open):

1. **Load/stream:** reload page — progress to 50,000, then live streaming at ~25/s.
2. **DOM cap:** run `setInterval(() => console.log(document.querySelectorAll('.log-row').length), 1000)` — must never exceed 60 (also see the DOM Nodes stat and console.assert).
3. **Scroll:** drag scrollbar fast up/down — no gaps/overlap/flicker.
4. **Filter:** click ERROR card or ERROR pill — filtered list updates; counts/range update.
5. **Search:** type `database` (or `timeout`) — highlights + match count; Next/Prev jump correctly; regex toggle works; invalid regex shows error.
6. **Sticky scroll:** scroll up while streaming — position holds, Jump to Latest appears; click it — returns to tail and re-pins.
7. **Pause/Resume:** button and `Ctrl+Shift+P`.
8. **Controls:** Clear Search/Filters, Select All, toggles, copy selected/visible, download TXT/JSON, timestamps/lines/font/compact, Clear Display (data intact), Reset Demo, shortcuts dialog.
9. **Resize/zoom:** resize window and browser zoom in/out — rows remain within cap, no blank gaps.
10. **Endurance:** let stream run; memory stays bounded (200k cap), no console errors.

## Screenshots / demo

- Add `screenshot.png` (dashboard view) and optionally a GIF/video of streaming + scroll + filter/search.
- Suggested demo capture: load 50k → show DOM node count → scroll up (Jump to Latest appears) → filter ERROR → search `database` → Next/Prev → Pause/Resume.

## Deployment (GitHub Pages / Netlify)

### GitHub Pages
1. Push the folder contents to a repo (or `/docs`).
2. Repo Settings → Pages → Deploy from branch (`main`, `/root` or `/docs`).
3. Open the provided URL.

### Netlify
1. Drag-and-drop the `LogStream-50K` folder into Netlify Drop, or connect the repo.
2. Build command: *none*. Publish directory: the folder containing `index.html`.

## Known limitations

- JS heap stat uses `performance.memory` (Chromium-based browsers); shows `n/a` elsewhere.
- `setInterval` is clamped by browser timers in background tabs; the engine compensates by wall-clock catch-up (bounded per tick) when visible again.
- Extremely zoomed-out viewports trigger row-height scaling to preserve the 60-node cap (rows become taller) — this is intentional to honor the hard DOM limit.
- Search scans the filtered array (O(n) over data, no DOM) per debounced query; at 50k–200k this is fast in practice but not indexed.

## Future improvements

- Web Worker for generation + indexing.
- Inverted index for instant search over very large buffers.
- Column resizing / column chooser.
- Persisted filter/search presets.
- Export visible range / selected range.

---

## Required explanations

### QUESTION 01 — How `.log-row` elements are updated on scroll (and the 60-node guarantee)

**Approach:** a **fixed reusable node pool** (not destroy/recreate). The pool lives in `#rowPool` inside a scrollable viewport. On every render (scheduled by scroll/stream/filter via a dirty flag + one `requestAnimationFrame`):

1. **Read phase (once):** read `viewport.clientHeight` and `viewport.scrollTop`.
2. **Compute window (pure math):** `planWindow()` picks an effective `rowHeight` and `overscan` so the window fits the budget, then `getVisibleRange(scrollTop, viewportHeight, rowHeight, totalCount, overscan)` returns `{start, end, offsetY}` using:
   - `start = max(0, floor(scrollTop/rowHeight) - overscan)`
   - `visible = ceil(viewportHeight/rowHeight) + overscan*2`
   - `end = min(totalCount, start + visible)` then clamped so `end-start <= 60`
   - `offsetY = start * rowHeight`
3. **Size spacers:** `#fullHeight = total*rowHeight`, `#topSpacer = offsetY`, `#bottomSpacer = (total-end)*rowHeight` (scrollbar represents the full filtered dataset).
4. **Bind pool:** `ensurePool(end-start)` creates rows only up to 60 total and never more. For each pool slot `i`, row shows `view[start+i]` (or is hidden). Unchanged rows (same id/level/match/selection/query key) are skipped; changed rows update text via `textContent`/text nodes/`<mark>` only.
5. **Invariant:** `console.assert(document.querySelectorAll('.log-row').length <= 60, 'Virtualization DOM limit exceeded')` runs after every render and during initialization.

**Zoomed out / huge viewport:** if the viewport is tall enough that even 0 overscan would need >60 rows at the configured height, `planWindow()` increases the effective row height (and sets CSS `--row-h`) so `visible rows + small overscan <= 60`. Because the rendered window still covers the full viewport, there are no blank areas; the **60-node hard cap always takes priority**.

### QUESTION 02 — User vs programmatic scrolling, and Next Match scroll math

**Distinguishing scrolls (25 logs/sec):**
- `isPinnedToBottom` tracks whether the user is at the live tail (within `rowHeight*2` of bottom). `lastKnownScrollTop` records the last observed position.
- When the app scrolls (tail pinning, Jump to Latest, jump-to-match, trim compensation) it calls `setScrollTopProgrammatic(y)`, which sets `isProgrammaticScroll = true` and stores `expectedProgrammaticTop`. The `scroll` handler (passive) sees this, updates `lastKnownScrollTop`, clears the flag when position matches, and **returns without changing `isPinnedToBottom`**. So the app's own scroll never looks like user input.
- Genuine user intent is detected via `wheel` (deltaY), `touchstart/move` direction, pointer/scrollbar interaction, and keys (PageUp/Down, arrows, Home/End/Space). Upward intent detaches immediately (`isPinnedToBottom = false`, show Jump to Latest) before the next render can snap back. A scroll event that lands within the bottom threshold re-pins. While pinned, render writes `scrollTop` only when it meaningfully changes (once per frame), not per log; while detached, scrollTop is untouched.

**Next Match after a severity filter:**
- Search builds `matches[]` by scanning the **filtered** `view` (an array of references to logs passing the active severity/cutoff). Each entry is a *filtered-array index*.
- On Next/Prev (or filter change preserving a match by log id), `goToMatch(pos)` does:
  1. `filteredIndex = matches[pos]` (the match's position in the filtered view).
  2. resolve the original log via identity: `originalIndex = logs.indexOf(view[filteredIndex])` (for diagnostics/state; navigation does not use it for scroll).
  3. compute `targetScrollTop = filteredIndex * rowHeight` (clamped to `>= 0`), mark `isPinnedToBottom = false`.
  4. apply it via `setScrollTopProgrammatic(targetScrollTop)` and `scheduleRender()`.

Because the row height is fixed and spacers are `filteredIndex * rowHeight` / `(total-end)*rowHeight`, the target row lands exactly at the computed offset. Using the **filtered index** (never the original index) keeps navigation correct regardless of which severities are active.
