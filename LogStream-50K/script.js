/* script.js — LogStream 50K (Lite)
   Architecture:
   - Data layer: `logs` (every log, bounded) + `view` (severity-filtered refs).
   - Virtualization: #topSpacer / #rowPool / #bottomSpacer inside #viewport.
     Row height is fixed so scrollTop <-> index is O(1). Only a pooled set of
     reusable .log-row nodes (hard cap 60) exists in the DOM; scrolling
     rebinds pool nodes instead of creating/removing them. Density changes
     update ROW_H together with the CSS --row-h variable, keeping the two
     in sync.
   - Rendering: events only set `renderDirty`; a single rAF callback writes.
   - Sticky tail: `isPinnedToBottom` is true only while at the bottom. New logs
     auto-scroll only then (and only if the auto-follow setting is on).
   - Search: plain keyword or regex (toggle), highlighting + Next/Previous
     over the filtered view. Matches store view indexes.
   - Safety: all log text via textContent / createTextNode / <mark> elements.
*/
(function () {
  'use strict';

  /* ---------------- constants / mutable config ---------------- */
  var ROW_H = 28;               // fixed row height; mirrors --row-h in CSS
  var MAX_DOM_ROWS = 60;        // hard cap on .log-row elements
  var NOMINAL_OVERSCAN = 12;
  var INITIAL_COUNT = 50000;
  var LOAD_CHUNK = 2500;
  var MAX_LOGS = 200000;
  var TRIM_CHUNK = 10000;
  var SEARCH_DEBOUNCE_MS = 150;
  var MAX_CATCHUP_PER_TICK = 500; // bound burst size after a long background stall
  var streamRate = 25;          // logs/sec (Settings can change to 10/25/50)
  var followEnabled = true;      // Settings: auto-follow live tail

  var Gen = window.LogGenerator;
  if (!Gen) throw new Error('generator.js failed to load (window.LogGenerator missing)');
  // Data engine: owns id allocation, timestamps, level/service/message
  // generation. Historical window ends at engine-creation time.
  var engine = Gen.createEngine({ historicalCount: INITIAL_COUNT });

  /* ---------------- state ---------------- */
  var logs = [], view = []; // view holds the SAME object refs as logs (no copies)
  var counts = { INFO: 0, DEBUG: 0, WARN: 0, ERROR: 0 };
  // Multi-select severity set: each level independently on/off.
  // ALL pill = all four true; toggling off the sole active level re-enables all.
  var activeLevels = { INFO: true, DEBUG: true, WARN: true, ERROR: true };
  var currentMatchFilteredIndex = -1, currentMatchOriginalIndex = -1;
  var query = '', regexEnabled = false, queryRegex = null, regexError = false;
  var matches = [], currentMatch = -1;
  var loaded = false, streaming = false, isPinnedToBottom = true;
  var renderDirty = false, rafQueued = false, renderRafId = 0, fpsRafId = 0;
  var streamTimer = null, searchTimer = null, clockTimer = null, statsTimer = null;
  var resizeObserver = null, runtimeRunning = false, resumeStreaming = false;
  var lastStreamAt = 0;
  var viewRowH = ROW_H;      // effective row height for the current viewport
  var appliedRowH = ROW_H;   // last value written to the CSS --row-h variable
  var incomingThisSecond = 0;
  var renderedStart = 0, renderedEnd = 0;
  var lastRowKey = null;
  var selectedLogId = null;
  var displayCutoffId = 0; // Clear display hides logs <= this id (data model intact)
  var stressMode = false;
  var normalRateBeforeStress = 25;
  var lastRenderMs = 0;
  var actionStatusTimer = null;
  var errorRateHistory = [];
  var lastErrorTotalForSpark = 0;

  /* ---------------- DOM refs ---------------- */
  var $ = function (id) { return document.getElementById(id); };
  var viewport = $('viewport'), fullHeight = $('fullHeight');
  var topSpacer = $('topSpacer'), bottomSpacer = $('bottomSpacer');
  var rowPoolEl = $('rowPool'), emptyState = $('emptyState'), terminalPanel = $('terminalPanel');
  var pauseBtn = $('pauseBtn'), searchInput = $('searchInput'), clearBtn = $('clearSearchBtn');
  var regexBtn = $('regexToggleBtn'), prevBtn = $('prevMatchBtn'), nextBtn = $('nextMatchBtn');
  var jumpBtn = $('jumpBtn'), matchInfo = $('matchInfo');
  var liveDot = $('liveDot'), liveLabel = $('liveLabel');
  var connDot = $('connDot'), connDot2 = $('connDot2'), connText = $('connText');
  var liveClock = $('liveClock'), followState = $('followState');
  var loadBarWrap = $('loadBarWrap'), loadBar = $('loadBar'), loadText = $('loadText');
  var stTotal = $('stTotal'), stFiltered = $('stFiltered'), stDomCard = $('stDomCard'),
      stDomStatus = $('stDomStatus'), stRate = $('stRate'), stError = $('stError'), stWarn = $('stWarn');
  var stTotalBar = $('stTotalBar'), stFilteredBar = $('stFilteredBar'), stRateBar = $('stRateBar'),
      stErrorBar = $('stErrorBar'), stWarnBar = $('stWarnBar');
  var stRange = $('stRange'), stFps = $('stFps'), stRender = $('stRender'), stLastRender = $('stLastRender'),
      stScroll = $('stScroll'), stMem = $('stMem'), streamStatus = $('streamStatus'), perfIndicator = $('perfIndicator');
  var settingsBtn = $('settingsBtn'), settingsPanel = $('settingsPanel'), settingsClose = $('settingsClose');
  var followToggle = $('followToggle'), lineToggle = $('lineToggle'), timeToggle = $('timeToggle');
  var densitySel = $('densitySel'), rateSel = $('rateSel');
  var aboutDialog = $('aboutDialog'), helpDialog = $('helpDialog');
  var clearFiltersBtn = $('clearFiltersBtn'), selectAllLevelsBtn = $('selectAllLevelsBtn');
  var clearDisplayBtn = $('clearDisplayBtn'), resetDemoBtn = $('resetDemoBtn');
  var copySelectedBtn = $('copySelectedBtn'), copyVisibleBtn = $('copyVisibleBtn');
  var downloadTxtBtn = $('downloadTxtBtn'), downloadJsonBtn = $('downloadJsonBtn');
  var toggleTimeBtn = $('toggleTimeBtn'), toggleLineBtn = $('toggleLineBtn');
  var fontSizeSel = $('fontSizeSel'), compactBtn = $('compactBtn');
  var stressBtn = $('stressBtn'), helpBtn = $('helpBtn'), helpClose = $('helpClose');
  var actionStatus = $('actionStatus'), selectionInfo = $('selectionInfo');
  var errorSpark = $('errorSpark');

  function fmtNum(n) { return n.toLocaleString('en-US'); }
  function queryKey() { return (regexEnabled ? 'R' : 'T') + (regexError ? '!' : '') + query; }

  function setActionStatus(msg, isErr) {
    actionStatus.textContent = msg || '';
    actionStatus.style.color = isErr ? 'var(--error)' : 'var(--muted)';
    if (actionStatusTimer) clearTimeout(actionStatusTimer);
    if (msg) actionStatusTimer = setTimeout(function () { actionStatus.textContent = ''; }, 2200);
  }

  function actualDomRowCount() {
    // Real DOM measurement (not a cached counter), as required.
    return document.querySelectorAll('.log-row').length;
  }

  function normalizeLog(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var level = raw.level;
    if (level !== 'INFO' && level !== 'WARN' && level !== 'ERROR' && level !== 'DEBUG') level = 'INFO';
    var ts = Number(raw.timestamp);
    if (!isFinite(ts) || ts <= 0) ts = Date.now();
    var msg = raw.message == null ? '' : String(raw.message);
    if (msg.length > 4000) msg = msg.slice(0, 4000) + '…';
    var service = raw.service == null ? 'unknown-service' : String(raw.service).slice(0, 80);
    var source = raw.source == null ? 'unknown-source' : String(raw.source).slice(0, 80);
    var id = Number(raw.id);
    if (!isFinite(id) || id <= 0) id = nextLogId();
    return { id: id, timestamp: ts, level: level, service: service, source: source, message: msg };
  }
  // Monotonic fallback id source when engine is unavailable/reset; engine
  // normally owns ids, but this keeps validation safe.
  var _fallbackId = 500000;
  function nextLogId() { return ++_fallbackId; }
  var seenIds = Object.create(null);
  function ensureUniqueId(log) {
    if (seenIds[log.id]) {
      // preserve data by assigning a fresh unique id (do not drop the log)
      log.id = (engine && engine.stats ? engine.stats().nextId : nextLogId());
      if (seenIds[log.id]) log.id = nextLogId();
    }
    seenIds[log.id] = true;
    return log;
  }

  function logToLine(log) {
    return tsText(log) + ' [' + log.level + '] ' + log.service + ' (' + log.source + ') #' + log.id + ' ' + log.message;
  }
  function logToObject(log) {
    return { id: log.id, timestamp: log.timestamp, level: log.level, service: log.service, source: log.source, message: log.message };
  }
  function copyText(text, label) {
    if (!text) { setActionStatus('Nothing to copy.', true); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { setActionStatus(label + ' copied.'); }, function () { fallbackCopy(text, label); });
    } else {
      fallbackCopy(text, label);
    }
  }
  function fallbackCopy(text, label) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); setActionStatus(label + ' copied.'); }
    catch (e) { setActionStatus('Copy failed.', true); }
    document.body.removeChild(ta);
  }
  function downloadBlob(filename, content, mime) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 0);
    setActionStatus('Downloaded ' + filename + '.');
  }

  function drawSparkline() {
    if (!errorSpark) return;
    var ctx = errorSpark.getContext('2d');
    if (!ctx) return;
    var w = errorSpark.width, h = errorSpark.height;
    ctx.clearRect(0, 0, w, h);
    if (errorRateHistory.length < 2) return;
    var max = 1;
    for (var i = 0; i < errorRateHistory.length; i++) if (errorRateHistory[i] > max) max = errorRateHistory[i];
    ctx.beginPath();
    for (var j = 0; j < errorRateHistory.length; j++) {
      var x = (j / (errorRateHistory.length - 1)) * (w - 2) + 1;
      var y = h - 2 - (errorRateHistory[j] / max) * (h - 6);
      if (j === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#FF5C67';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  /* ---------------- virtual row pool ---------------- */
  var pool = [];

  function buildRow() {
    var row = document.createElement('div');
    row.className = 'log-row';
    var line = document.createElement('span'); line.className = 'c-line';
    var time = document.createElement('span'); time.className = 'c-time';
    var level = document.createElement('span'); level.className = 'c-level';
    var source = document.createElement('span'); source.className = 'c-source';
    var msg = document.createElement('span'); msg.className = 'c-msg';
    row.appendChild(line); row.appendChild(time); row.appendChild(level);
    row.appendChild(source); row.appendChild(msg);
    row._id = -1; row._level = ''; row._matchKind = ''; row._lineIdx = -1; row._sel = false;
    row._line = line; row._time = time; row._levelEl = level; row._source = source; row._msg = msg;
    return row;
  }

  /* Development invariant: the hard DOM budget. Checked after every render
     and during initialization (see calls in runRender/ensurePool/startup).
     console.assert only reports when the condition is false. */
  function assertDomLimit() {
    console.assert(
      document.querySelectorAll('.log-row').length <= 60,
      'Virtualization DOM limit exceeded'
    );
  }

  /* Pure visible-range math. Rows are uniform height, so:
       start  = first index that can intersect the viewport, pulled back
                by `overscan` rows (rendered above the fold);
       end    = start + (rows that fill the viewport + overscan both sides);
       offsetY = start * rowHeight — the exact px height the top spacer
                must occupy so rendered row `start` lands at scrollTop.
     The returned window is additionally hard-clamped to MAX_DOM_ROWS, so
     no caller can ever plan more DOM nodes than the budget allows. */
  function getVisibleRange(scrollTop, viewportHeight, rowHeight, totalCount, overscan) {
    if (totalCount <= 0 || rowHeight <= 0) return { start: 0, end: 0, offsetY: 0 };
    var start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    if (start > totalCount) start = totalCount; // stale scrollTop after shrink
    var visibleCount = Math.ceil(viewportHeight / rowHeight) + overscan * 2;
    var end = Math.min(totalCount, start + visibleCount);
    if (end - start > MAX_DOM_ROWS) end = start + MAX_DOM_ROWS; // hard budget
    return { start: start, end: end, offsetY: start * rowHeight };
  }

  /* Node budgeting for the current viewport. Normally the configured
     density height (ROW_H) is used and overscan shrinks first if the
     window would exceed 60 rows. If the viewport is so tall (huge
     monitor, browser zoom-out) that even zero overscan needs >60 rows,
     the effective row height is scaled up just enough for the visible
     rows (+minimal overscan) to fit the budget — the hard DOM limit wins,
     and because the window still covers the whole viewport there is no
     blank gap. Returns { rowH, overscan } for this frame. */
  function planWindow(viewportHeight) {
    if (!viewportHeight || viewportHeight <= 0) {
      return { rowH: ROW_H, overscan: NOMINAL_OVERSCAN };
    }
    var visible = Math.ceil(viewportHeight / ROW_H);
    if (visible > MAX_DOM_ROWS) {
      var minOverscan = 2;
      var budgetVisible = MAX_DOM_ROWS - minOverscan * 2;
      return { rowH: Math.max(8, Math.ceil(viewportHeight / budgetVisible)), overscan: minOverscan };
    }
    var overscan = NOMINAL_OVERSCAN;
    if (visible + overscan * 2 > MAX_DOM_ROWS) {
      overscan = Math.max(0, Math.floor((MAX_DOM_ROWS - visible) / 2));
    }
    return { rowH: ROW_H, overscan: overscan };
  }

  function ensurePool(count) {
    while (pool.length < count && pool.length < MAX_DOM_ROWS) {
      var row = buildRow();
      pool.push(row);
      rowPoolEl.appendChild(row);
    }
    assertDomLimit();
    return Math.min(count, pool.length); // never exceeds the cap
  }

  function fmtTime(ts) {
    var d = new Date(ts);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
           '.' + p(Math.floor(d.getMilliseconds() / 10));
  }

  // Ranges [start,end) of `query` inside `text`, honouring regex mode.
  function findRanges(text) {
    if (!query) return null;
    var ranges = [], m, guard = 0;
    if (regexEnabled) {
      if (!queryRegex) return null;
      var re = new RegExp(queryRegex.source, 'gi');
      while ((m = re.exec(text)) !== null && guard++ < 100) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        ranges.push([m.index, m.index + m[0].length]);
      }
    } else {
      var lower = text.toLowerCase(), pos = 0, idx;
      while ((idx = lower.indexOf(query, pos)) !== -1) {
        ranges.push([idx, idx + query.length]);
        pos = idx + query.length;
      }
    }
    return ranges.length ? ranges : null;
  }

  // Write log text into a cell using textContent/<mark> nodes only.
  function fillCell(cell, text, isCurrentMatch) {
    var ranges = findRanges(text);
    if (!ranges) { cell.textContent = text; return; }
    cell.textContent = '';
    var pos = 0;
    for (var i = 0; i < ranges.length; i++) {
      var s = ranges[i][0], e = ranges[i][1];
      if (s > pos) cell.appendChild(document.createTextNode(text.slice(pos, s)));
      var mark = document.createElement('mark');
      mark.className = isCurrentMatch ? 'hl hl-current' : 'hl';
      mark.textContent = text.slice(s, e);
      cell.appendChild(mark);
      pos = e;
    }
    if (pos < text.length) cell.appendChild(document.createTextNode(text.slice(pos)));
  }

  /* ---------------- filtering & search ---------------- */
  function passesLevel(log) {
    return activeLevels[log.level] === true && (displayCutoffId === 0 || log.id > displayCutoffId);
  }

  // Lazily cached timestamp representations (computed once per log, then
  // reused by every search/highlight pass over it).
  function tsText(log) {
    if (!log._tsText) log._tsText = fmtTime(log.timestamp);
    return log._tsText;
  }
  function isoText(log) {
    if (!log._iso) log._iso = new Date(log.timestamp).toISOString();
    return log._iso;
  }

  // Case-insensitive plain search over message, service, source, level
  // and timestamp (display format HH:MM:SS.cc plus ISO 8601). Regex mode
  // tests the same fields. Only ever called on the filtered view scan
  // (debounced) and on ~60 rendered rows — never per keystroke over the DOM.
  function matchesQuery(log) {
    if (!query || regexError) return false;
    if (regexEnabled) {
      return !!queryRegex && (queryRegex.test(log.message) ||
             queryRegex.test(log.service) || queryRegex.test(log.source) ||
             queryRegex.test(tsText(log)) || queryRegex.test(isoText(log)));
    }
    return log.message.toLowerCase().indexOf(query) !== -1 ||
           log.service.toLowerCase().indexOf(query) !== -1 ||
           log.source.toLowerCase().indexOf(query) !== -1 ||
           log.level.toLowerCase() === query ||
           tsText(log).indexOf(query) !== -1 ||
           isoText(log).toLowerCase().indexOf(query) !== -1;
  }

  function rebuildMatches() {
    matches.length = 0;
    if (!query || regexError) { currentMatch = -1; updateMatchUI(); return; }
    for (var i = 0; i < view.length; i++) {
      if (matchesQuery(view[i])) matches.push(i);
    }
    if (currentMatch >= matches.length) currentMatch = matches.length ? 0 : -1;
    updateMatchUI();
  }

  function rebuildView() {
    // Remember the currently-selected matched log by id so a filter change
    // or trim can re-locate the SAME log in the rebuilt matches (its
    // filtered index will differ; its identity does not).
    var keepId = null;
    if (query && currentMatch >= 0 && matches[currentMatch] < view.length) {
      var cur = view[matches[currentMatch]];
      if (cur) keepId = cur.id;
    }
    view.length = 0;
    for (var i = 0; i < logs.length; i++) {
      if (passesLevel(logs[i])) view.push(logs[i]);
    }
    rebuildMatches();
    if (keepId !== null) {
      for (var p = 0; p < matches.length; p++) {
        if (view[matches[p]].id === keepId) { currentMatch = p; break; }
      }
      updateMatchUI();
    }
    emptyState.hidden = view.length !== 0;
  }

  function countActiveLevels() {
    var n = 0;
    for (var k in activeLevels) if (activeLevels[k]) n++;
    return n;
  }
  function updatePills() {
    var all = countActiveLevels() === 4;
    var pills = document.querySelectorAll('.sev-pill');
    for (var i = 0; i < pills.length; i++) {
      var lvl = pills[i].getAttribute('data-level');
      var on = lvl === 'ALL' ? all : activeLevels[lvl] === true;
      pills[i].classList.toggle('active', on);
      pills[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  function applyLevelChange() {
    updatePills();
    if (!loaded) { scheduleRender(); return; }
    rebuildView();
    if (query && !regexError && matches.length) {
      if (currentMatch < 0 || currentMatch >= matches.length) currentMatch = 0;
      goToMatch(currentMatch); // re-locate preserved match at its NEW filtered index
    } else {
      isPinnedToBottom = true;
      updateFollowUI();
      scheduleRender();
    }
  }
  // Exclusive setter (stat cards): ALL, or exactly one level.
  function setLevel(v) {
    var k;
    if (v === 'ALL') { for (k in activeLevels) activeLevels[k] = true; }
    else { for (k in activeLevels) activeLevels[k] = (k === v); }
    applyLevelChange();
  }
  // Severity pill behavior:
  // - ALL => select all.
  // - When all levels are active, clicking one level makes it EXCLUSIVE
  //   (quick "show only ERROR" path). 
  // - When already filtered, clicking toggles that level (multi-select).
  // - Toggling off the last active level falls back to ALL (never empty).
  function toggleLevel(v) {
    if (v === 'ALL') { setLevel('ALL'); return; }
    if (countActiveLevels() === 4) { setLevel(v); return; }
    if (activeLevels[v] && countActiveLevels() === 1) { setLevel('ALL'); return; }
    activeLevels[v] = !activeLevels[v];
    applyLevelChange();
  }

  /* ---------------- append / trim ---------------- */
  // Single ingestion path for historical AND streamed logs: the engine's
  // object is stored by reference in `logs`, and by reference in `view`
  // when it passes the severity filter — identical filtering rules, zero
  // per-log copying. Generation never touches the DOM.
  function appendLog(raw) {
    var log = normalizeLog(raw);
    if (!log) return null;
    ensureUniqueId(log);
    logs.push(log);
    counts[log.level] = (counts[log.level] || 0) + 1;
    if (passesLevel(log)) {
      if (query && !regexError && matchesQuery(log)) matches.push(view.length);
      view.push(log);
    }
    incomingThisSecond++;
    return log;
  }

  function trimOldestIfNeeded() {
    if (logs.length <= MAX_LOGS) return;
    var removedVisible = 0;
    for (var i = 0; i < TRIM_CHUNK && i < logs.length; i++) {
      if (passesLevel(logs[i])) removedVisible++;
    }
    var removed = logs.splice(0, TRIM_CHUNK);
    for (var j = 0; j < removed.length; j++) {
      counts[removed[j].level]--;
      delete seenIds[removed[j].id];
    }
    rebuildView();
    if (!isPinnedToBottom) {
      var adj = viewport.scrollTop - removedVisible * viewRowH;
      setScrollTopProgrammatic(adj > 0 ? adj : 0);
    }
  }

  /* ---------------- rendering (rAF-batched) ---------------- */
  function scheduleRender() {
    if (!runtimeRunning) return;
    renderDirty = true;
    if (!rafQueued) { rafQueued = true; renderRafId = requestAnimationFrame(runRender); }
  }

  var renderMsEma = 0;
  function runRender() {
    rafQueued = false; renderRafId = 0;
    if (!renderDirty) return;
    renderDirty = false;
    var t0 = performance.now();

    var total = view.length;
    // Single layout-read phase per render (no read/write interleaving):
    // height and scrollTop are read once, all writes happen afterwards.
    var vh = viewport.clientHeight;
    var st = viewport.scrollTop;
    var plan = planWindow(vh);
    viewRowH = plan.rowH;
    if (viewRowH !== appliedRowH) {
      appliedRowH = viewRowH;
      viewport.style.setProperty('--row-h', viewRowH + 'px');
    }
    var following = isPinnedToBottom && followEnabled;
    var effTop = following ? Math.max(0, total * viewRowH - vh) : st;
    var range = getVisibleRange(effTop, vh, viewRowH, total, plan.overscan);
    var startIdx = range.start;
    var endIdx = range.end;
    ensurePool(endIdx - startIdx);
    renderedStart = startIdx; renderedEnd = endIdx;

    // Full-height spacer: total * rowH. It (plus top/bottom spacers below)
    // makes the scrollbar represent the complete filtered dataset.
    if (fullHeight) fullHeight.style.height = (total * viewRowH) + 'px';
    topSpacer.style.height = range.offsetY + 'px';
    bottomSpacer.style.height = ((total - endIdx) * viewRowH) + 'px';

    var shown = endIdx - startIdx;
    var key = queryKey();
    for (var i = 0; i < pool.length; i++) {
      var row = pool[i];
      if (i >= shown) { row.style.display = 'none'; continue; }
      row.style.display = '';
      var log = view[startIdx + i];
      if (!log) continue;
      var viewIdx = startIdx + i;
      var isMatch = query !== '' && !regexError && matchesQuery(log);
      var isCurrent = currentMatch >= 0 && matches[currentMatch] === viewIdx;
      var kind = isCurrent ? 'cur' : (isMatch ? 'match' : '');
      var isSel = log.id === selectedLogId;
      if (row._id === log.id && row._level === log.level && row._matchKind === kind &&
          row._lineIdx === viewIdx && row._sel === isSel && lastRowKey === key) {
        continue; // unchanged: skip DOM writes
      }
      row._id = log.id; row._level = log.level; row._matchKind = kind; row._lineIdx = viewIdx; row._sel = isSel;
      row._line.textContent = fmtNum(viewIdx + 1);
      fillCell(row._time, tsText(log), isCurrent);
      row._levelEl.textContent = log.level;
      row._levelEl.className = 'c-level lvl-' + log.level;
      fillCell(row._source, log.service, isCurrent);
      row.title = log.source + ' · #' + log.id;
      fillCell(row._msg, log.message, isCurrent);
      row.className = 'log-row' + (viewIdx % 2 ? ' is-alt' : '') +
        (kind === 'cur' ? ' is-current-match' : kind === 'match' ? ' is-match' : '') +
        (log.id === selectedLogId ? ' is-selected' : '');
    }
    lastRowKey = key;

    if (following && Math.abs(st - effTop) > 1) {
      setScrollTopProgrammatic(effTop); // at most once per frame, never per log
    } else if (following) {
      lastKnownScrollTop = effTop;
    }
    emptyState.hidden = total !== 0;
    assertDomLimit(); // invariant after every render

    var ms = performance.now() - t0;
    lastRenderMs = ms;
    renderMsEma = renderMsEma === 0 ? ms : renderMsEma * 0.8 + ms * 0.2;
  }

  /* ---------------- intelligent sticky auto-scroll ----------------
     State machine:
       isPinnedToBottom — user is at / following the live tail.
       isProgrammaticScroll + expectedProgrammaticTop — pending scroll
         events were caused by us (tail pinning, jump-to-match, trim
         compensation), not the user. Such events only update
         lastKnownScrollTop and schedule a render; they NEVER change the
         pinned state, so our own pinning can't detach us and a
         jump-to-match can't accidentally re-pin.
       lastKnownScrollTop — last observed scrollTop from either source.
     Genuine input (wheel/touch/pointer/scroll keys) clears the
     programmatic flag immediately — intent arrives before the resulting
     scroll event — and the next scroll event is then evaluated as user
     scrolling: within pinThreshold() of the bottom re-pins, anything
     above detaches instantly and reveals Jump to Latest. Distance is
     computed from the data model (view.length × rowH) rather than
     scrollHeight reads, keeping the handler cheap during sustained
     scrolling. While pinned, rendering paints the bottom window directly
     from effTop math and writes scrollTop only when it changed (>1px),
     at most once per animation frame — never per log. While detached,
     streaming only appends to the data model; scrollTop and the spacers
     above the fold are left untouched. */
  var isProgrammaticScroll = false;
  var expectedProgrammaticTop = null;
  var lastKnownScrollTop = 0;
  function pinThreshold() { return viewRowH * 2; }

  function setScrollTopProgrammatic(y) {
    expectedProgrammaticTop = y;
    isProgrammaticScroll = true;
    viewport.scrollTop = y;
    lastKnownScrollTop = viewport.scrollTop;
  }
  // `detach` = input directed away from the bottom (wheel up, finger
  // down, ArrowUp/PageUp/Home). Detaching HERE, on intent, matters: if we
  // waited for the scroll event, the next pinned render (same frame)
  // would snap scrollTop back to the bottom and win the race. The
  // subsequent genuine scroll event re-evaluates distance, so a small
  // upward nudge that stays within the threshold simply re-pins.
  function onUserScrollIntent(detach) {
    isProgrammaticScroll = false;
    expectedProgrammaticTop = null;
    if (detach && isPinnedToBottom) {
      isPinnedToBottom = false;
      updateFollowUI();
    }
  }
  var lastTouchY = null;
  function onWheelIntent(e) { onUserScrollIntent(e.deltaY < 0); }
  function onTouchStart(e) {
    lastTouchY = e.touches.length ? e.touches[0].clientY : null;
    onUserScrollIntent(false);
  }
  function onTouchMove(e) {
    if (!e.touches.length) return;
    var y = e.touches[0].clientY;
    // Finger moving down scrolls content toward the top (away from bottom).
    onUserScrollIntent(lastTouchY !== null && y > lastTouchY);
    lastTouchY = y;
  }
  function updateFollowUI() {
    jumpBtn.hidden = isPinnedToBottom;
    var following = isPinnedToBottom && followEnabled;
    followState.textContent = following ? 'Following tail'
      : isPinnedToBottom ? 'At live tail — auto-follow off' : 'History — detached';
    followState.className = 'follow-state' + (following ? '' : ' detached');
  }
  function jumpToLive() {
    isPinnedToBottom = true;
    if (!followEnabled) { followEnabled = true; followToggle.checked = true; }
    updateFollowUI();
    scheduleRender(); // render pins scrollTop programmatically, once
  }
  function onViewportScroll() {
    var st = viewport.scrollTop;
    if (isProgrammaticScroll) {
      var expected = expectedProgrammaticTop;
      lastKnownScrollTop = st;
      if (expected === null || Math.abs(st - expected) <= 1) {
        isProgrammaticScroll = false;
        expectedProgrammaticTop = null;
      }
      scheduleRender();
      return;
    }
    lastKnownScrollTop = st;
    var distanceToBottom = view.length * viewRowH - st - viewport.clientHeight;
    isPinnedToBottom = distanceToBottom <= pinThreshold();
    updateFollowUI();
    scheduleRender();
  }
  viewport.addEventListener('scroll', onViewportScroll, { passive: true });
  viewport.addEventListener('wheel', onWheelIntent, { passive: true });
  viewport.addEventListener('touchstart', onTouchStart, { passive: true });
  viewport.addEventListener('touchmove', onTouchMove, { passive: true });
  viewport.addEventListener('pointerdown', function () { onUserScrollIntent(false); }, { passive: true });
  viewport.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') onUserScrollIntent(true);
    else if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'End' || e.key === ' ') onUserScrollIntent(false);
  });
  jumpBtn.addEventListener('click', jumpToLive);

  /* ---------------- streaming ---------------- */
  function setStreaming(on) {
    streaming = on;
    pauseBtn.textContent = on ? '❚❚  Pause stream' : '▶  Resume stream';
    pauseBtn.classList.toggle('is-resume', !on);
    var dotCls = 'status-dot ' + (on ? 'on' : 'paused');
    connDot.className = dotCls; connDot2.className = dotCls;
    liveDot.className = 'live-dot ' + (on ? 'on' : 'paused');
    liveLabel.textContent = on
      ? 'LIVE — streaming ' + streamRate + ' logs/sec'
      : 'Paused — stream held';
    streamStatus.textContent = on ? 'Streaming · ' + streamRate + '/s' : 'Paused';
    streamStatus.className = on ? '' : 'warn-text';
    document.body.classList.toggle('is-paused', loaded && !on);
  }
  // Streaming is independent of rendering: the tick only appends to the
  // data arrays and requests a frame. Expected count is derived from
  // elapsed wall time, so a busy/throttled main thread cannot lose logs —
  // the next tick catches up (bounded per tick to avoid a freeze after a
  // very long background stall).
  function streamTick() {
    if (!streaming || !loaded) return;
    var now = Date.now();
    var tickMs = 1000 / streamRate;
    var due = Math.floor((now - lastStreamAt) / tickMs);
    if (due <= 0) return;
    var n = Math.min(due, MAX_CATCHUP_PER_TICK);
    for (var i = 0; i < n; i++) appendLog(engine.generateOne());
    lastStreamAt += n * tickMs;
    if (due > MAX_CATCHUP_PER_TICK) lastStreamAt = now; // resync after huge stall
    trimOldestIfNeeded();
    scheduleRender();
  }
  function startStreamTimer() {
    if (streamTimer) clearInterval(streamTimer);
    lastStreamAt = Date.now();
    streamTimer = setInterval(streamTick, Math.max(10, 1000 / streamRate));
  }
  pauseBtn.addEventListener('click', function () {
    setStreaming(!streaming);
    if (streaming) { isPinnedToBottom = true; updateFollowUI(); lastStreamAt = Date.now(); }
    scheduleRender();
  });

  /* ---------------- search controls ---------------- */
  function updateClearBtn() { clearBtn.disabled = searchInput.value.length === 0; }

  function applySearch() {
    var raw = searchInput.value.trim();
    if (regexEnabled) {
      query = raw.slice(0, 200);
      if (!query) { queryRegex = null; regexError = false; }
      else {
        try { queryRegex = new RegExp(query, 'i'); regexError = false; }
        catch (e) { queryRegex = null; regexError = true; }
      }
    } else {
      query = raw.toLowerCase().slice(0, 200);
      queryRegex = null; regexError = false;
    }
    currentMatch = -1;
    rebuildMatches();
    if (query && !regexError && matches.length) goToMatch(0);
    updateMatchUI();
    updateClearBtn();
    scheduleRender();
  }
  searchInput.addEventListener('input', function () {
    updateClearBtn();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(applySearch, SEARCH_DEBOUNCE_MS);
  });
  searchInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      clearTimeout(searchTimer);
      applySearch();
      if (e.shiftKey) stepMatch(-1); else stepMatch(1);
      e.preventDefault();
    } else if (e.key === 'ArrowDown') {
      clearTimeout(searchTimer); applySearch(); stepMatch(1); e.preventDefault();
    } else if (e.key === 'ArrowUp') {
      clearTimeout(searchTimer); applySearch(); stepMatch(-1); e.preventDefault();
    }
  });
  clearBtn.addEventListener('click', function () {
    searchInput.value = '';
    applySearch();
    searchInput.focus();
  });
  regexBtn.addEventListener('click', function () {
    regexEnabled = !regexEnabled;
    regexBtn.setAttribute('aria-pressed', regexEnabled ? 'true' : 'false');
    applySearch();
    searchInput.focus();
  });

  function updateMatchUI() {
    matchInfo.classList.remove('error');
    if (regexError) { matchInfo.textContent = 'Invalid regex'; matchInfo.classList.add('error'); return; }
    if (!query) { matchInfo.textContent = '—'; return; }
    matchInfo.textContent = matches.length === 0
      ? '0 matches'
      : (currentMatch + 1) + ' / ' + matches.length + ' matches';
  }

  // Match navigation: `matches` stores FILTERED-array indexes (built by
  // scanning `view`), so navigation math is done in filtered space, never
  // original-logs space. The original index is resolved once per jump for
  // diagnostics (matchState) via the shared object reference.
  function goToMatch(matchPos) {
    if (matchPos < 0 || matchPos >= matches.length) return;
    currentMatch = matchPos;
    var filteredIndex = matches[matchPos];
    currentMatchFilteredIndex = filteredIndex;
    var targetLog = view[filteredIndex];
    currentMatchOriginalIndex = targetLog ? logs.indexOf(targetLog) : -1;
    isPinnedToBottom = false;
    updateFollowUI();
    var targetScrollTop = filteredIndex * viewRowH;
    setScrollTopProgrammatic(targetScrollTop > 0 ? targetScrollTop : 0);
    updateMatchUI();
    scheduleRender();
  }
  function stepMatch(dir) {
    if (!matches.length) { updateMatchUI(); return; }
    var next = currentMatch < 0
      ? (dir > 0 ? 0 : matches.length - 1)
      : (currentMatch + dir + matches.length) % matches.length;
    goToMatch(next);
  }
  nextBtn.addEventListener('click', function () { stepMatch(1); });
  prevBtn.addEventListener('click', function () { stepMatch(-1); });

  var pillEls = document.querySelectorAll('.sev-pill');
  for (var p = 0; p < pillEls.length; p++) {
    pillEls[p].addEventListener('click', function () { toggleLevel(this.getAttribute('data-level')); });
  }

  /* ---------------- settings panel ---------------- */
  function setSettingsOpen(open) {
    settingsPanel.hidden = !open;
    settingsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  settingsBtn.addEventListener('click', function () { setSettingsOpen(settingsPanel.hidden); });
  settingsClose.addEventListener('click', function () { setSettingsOpen(false); settingsBtn.focus(); });
  document.addEventListener('click', function (e) {
    if (!settingsPanel.hidden &&
        !settingsPanel.contains(e.target) && !settingsBtn.contains(e.target)) {
      setSettingsOpen(false);
    }
  });
  document.addEventListener('keydown', function (e) {
    var inField = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (e.key === 'Escape') {
      if (helpDialog && helpDialog.open) { helpDialog.close(); return; }
      if (aboutDialog && aboutDialog.open) { aboutDialog.close(); return; }
      if (!settingsPanel.hidden) { setSettingsOpen(false); return; }
      if (searchInput.value) { searchInput.value = ''; applySearch(); setActionStatus('Search cleared.'); return; }
      if (document.activeElement === searchInput) { searchInput.blur(); return; }
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault(); searchInput.focus(); searchInput.select(); return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'p' || e.key === 'P')) {
      e.preventDefault(); if (!pauseBtn.disabled) pauseBtn.click(); return;
    }
    if (e.key === 'End' && !inField) {
      e.preventDefault(); jumpToLive(); return;
    }
    if (e.key === '/' && !inField) {
      e.preventDefault();
      searchInput.focus();
      return;
    }
  });
  followToggle.addEventListener('change', function () {
    followEnabled = followToggle.checked;
    if (followEnabled) isPinnedToBottom = true;
    updateFollowUI();
    scheduleRender();
  });
  lineToggle.addEventListener('change', function () {
    setLinesVisible(lineToggle.checked);
  });
  timeToggle.addEventListener('change', function () {
    setTimestampsVisible(timeToggle.checked);
  });
  densitySel.addEventListener('change', function () {
    ROW_H = parseInt(densitySel.value, 10) || 28;
    viewport.style.setProperty('--row-h', ROW_H + 'px');
    scheduleRender();
  });
  rateSel.addEventListener('change', function () {
    streamRate = parseInt(rateSel.value, 10) || 25;
    if (streaming) startStreamTimer();
    setStreaming(streaming);
  });

  /* ---------------- sidebar navigation ---------------- */
  function flash(el) {
    if (!el) return;
    el.classList.add('flash');
    setTimeout(function () { el.classList.remove('flash'); }, 1000);
  }
  function handleNav(name) {
    var items = document.querySelectorAll('.nav-item');
    for (var i = 0; i < items.length; i++) {
      items[i].classList.toggle('active', items[i].getAttribute('data-nav') === name);
    }
    if (name === 'overview') {
      $('mainCol').scrollTop = 0;
      flash($('statsCards'));
    } else if (name === 'terminal') {
      jumpToLive();
      viewport.focus({ preventScroll: true });
    } else if (name === 'search') {
      searchInput.focus();
      searchInput.select();
    } else if (name === 'perf') {
      flash($('statsCards'));
      flash($('statusBar'));
    } else if (name === 'config') {
      setSettingsOpen(true);
    } else if (name === 'about') {
      $('aboutTotal').textContent = fmtNum(logs.length);
      $('aboutFiltered').textContent = fmtNum(view.length);
      $('aboutDom').textContent = rowPoolEl.querySelectorAll('.log-row').length + ' / ' + MAX_DOM_ROWS;
      $('aboutRate').textContent = streamRate + ' logs/sec';
      if (!aboutDialog.open) aboutDialog.showModal();
    }
  }
  var navEls = document.querySelectorAll('.nav-item');
  for (var n = 0; n < navEls.length; n++) {
    navEls[n].addEventListener('click', function () { handleNav(this.getAttribute('data-nav')); });
  }
  $('aboutClose').addEventListener('click', function () { aboutDialog.close(); });

  /* ---------------- row selection & actions ---------------- */
  function getLogById(id) {
    // linear scan is fine only on explicit user action (not on render path)
    for (var i = logs.length - 1; i >= 0; i--) if (logs[i].id === id) return logs[i];
    return null;
  }
  function updateSelectionInfo() {
    if (selectedLogId == null) { selectionInfo.textContent = 'No row selected'; return; }
    var log = getLogById(selectedLogId);
    selectionInfo.textContent = log ? ('Selected #' + log.id + ' [' + log.level + '] ' + log.service) : 'Selected row (scrolled out of buffer)';
  }
  rowPoolEl.addEventListener('click', function (e) {
    var node = e.target;
    while (node && node !== rowPoolEl) {
      if (node.classList && node.classList.contains('log-row')) {
        var idx = Array.prototype.indexOf.call(rowPoolEl.children, node);
        if (idx >= 0 && pool[idx] && pool[idx]._id > 0) {
          selectedLogId = (selectedLogId === pool[idx]._id) ? null : pool[idx]._id;
          updateSelectionInfo();
          scheduleRender();
        }
        return;
      }
      node = node.parentNode;
    }
  });

  function getVisibleLogs() {
    var out = [];
    for (var i = renderedStart; i < renderedEnd && i < view.length; i++) out.push(view[i]);
    return out;
  }

  clearFiltersBtn.addEventListener('click', function () { displayCutoffId = 0; setLevel('ALL'); setActionStatus('Filters cleared (display restored).'); });
  selectAllLevelsBtn.addEventListener('click', function () { setLevel('ALL'); setActionStatus('All severity levels selected.'); });
  clearSearchBtn.addEventListener('click', function () { searchInput.value = ''; applySearch(); searchInput.focus(); setActionStatus('Search cleared.'); });

  copySelectedBtn.addEventListener('click', function () {
    var log = selectedLogId == null ? null : getLogById(selectedLogId);
    if (!log) { setActionStatus('No log selected. Click a row first.', true); return; }
    copyText(logToLine(log), 'Selected log');
  });
  copyVisibleBtn.addEventListener('click', function () {
    var lines = getVisibleLogs().map(logToLine);
    copyText(lines.join('\n'), 'Visible logs (' + lines.length + ')');
  });
  downloadTxtBtn.addEventListener('click', function () {
    // Filtered logs export (current severity/search-filtered view = view without search restriction? Spec says filtered logs)
    // We export the severity-filtered "view" (all logs passing current filters).
    var lines = [];
    for (var i = 0; i < view.length; i++) lines.push(logToLine(view[i]));
    downloadBlob('logstream-filtered.txt', lines.join('\n') + '\n', 'text/plain;charset=utf-8');
  });
  downloadJsonBtn.addEventListener('click', function () {
    var arr = [];
    for (var i = 0; i < view.length; i++) arr.push(logToObject(view[i]));
    downloadBlob('logstream-filtered.json', JSON.stringify(arr, null, 2), 'application/json');
  });

  function setTimestampsVisible(on) {
    terminalPanel.classList.toggle('no-time', !on);
    toggleTimeBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (timeToggle) timeToggle.checked = on;
  }
  function setLinesVisible(on) {
    terminalPanel.classList.toggle('no-lines', !on);
    toggleLineBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (lineToggle) lineToggle.checked = on;
  }
  toggleTimeBtn.addEventListener('click', function () { setTimestampsVisible(terminalPanel.classList.contains('no-time')); });
  toggleLineBtn.addEventListener('click', function () { setLinesVisible(terminalPanel.classList.contains('no-lines')); });

  fontSizeSel.addEventListener('change', function () {
    var size = parseFloat(fontSizeSel.value) || 12.5;
    if (size < 10 || size > 20) size = 12.5;
    viewport.style.fontSize = size + 'px';
    scheduleRender();
  });
  compactBtn.addEventListener('click', function () {
    var on = !terminalPanel.classList.contains('compact');
    terminalPanel.classList.toggle('compact', on);
    compactBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    // compact also uses smaller row height for density
    if (on) { densitySel.value = '24'; ROW_H = 24; viewport.style.setProperty('--row-h', '24px'); }
    else { densitySel.value = '28'; ROW_H = 28; viewport.style.setProperty('--row-h', '28px'); }
    scheduleRender();
  });

  clearDisplayBtn.addEventListener('click', function () {
    // Clear visible terminal without corrupting data model.
    if (logs.length > 0) displayCutoffId = logs[logs.length - 1].id;
    selectedLogId = null;
    updateSelectionInfo();
    rebuildView();
    isPinnedToBottom = true;
    updateFollowUI();
    scheduleRender();
    setActionStatus('Display cleared. Buffered logs are intact (Reset restores full demo).');
  });

  function stopStreamTimer() { if (streamTimer) { clearInterval(streamTimer); streamTimer = null; } }
  function resetDemo() {
    stopStreamTimer();
    streaming = false;
    loaded = false;
    logs.length = 0; view.length = 0; matches.length = 0;
    counts.INFO = 0; counts.DEBUG = 0; counts.WARN = 0; counts.ERROR = 0;
    seenIds = Object.create(null);
    _fallbackId = 500000;
    displayCutoffId = 0; selectedLogId = null; currentMatch = -1;
    currentMatchFilteredIndex = -1; currentMatchOriginalIndex = -1;
    errorRateHistory.length = 0; lastErrorTotalForSpark = 0;
    renderMsEma = 0; lastRenderMs = 0; fpsValue = 0; fpsFrames = 0;
    incomingThisSecond = 0; lastKnownScrollTop = 0;
    isPinnedToBottom = true; isProgrammaticScroll = false; expectedProgrammaticTop = null;
    query = ''; regexEnabled = false; queryRegex = null; regexError = false;
    searchInput.value = ''; updateMatchUI(); updateClearBtn();
    regexBtn.setAttribute('aria-pressed', 'false');
    stressMode = false; stressBtn.setAttribute('aria-pressed', 'false'); stressBtn.textContent = 'Stress Test';
    streamRate = 25; rateSel.value = '25';
    setLevel('ALL');
    setTimestampsVisible(true); setLinesVisible(true);
    terminalPanel.classList.remove('compact'); compactBtn.setAttribute('aria-pressed','false');
    fontSizeSel.value = '12.5'; viewport.style.fontSize = '';
    densitySel.value = '28'; ROW_H = 28; viewport.style.setProperty('--row-h', '28px');
    engine = Gen.createEngine({ historicalCount: INITIAL_COUNT });
    loadBarWrap.classList.remove('done');
    loadBar.style.width = '0%'; loadText.textContent = 'Generating 50,000 logs…';
    loadBarWrap.setAttribute('aria-valuenow', '0');
    pauseBtn.disabled = true; searchInput.disabled = true; regexBtn.disabled = true; nextBtn.disabled = true; prevBtn.disabled = true;
    liveLabel.textContent = 'Loading 50,000 logs…';
    connText.textContent = 'Reconnecting to prod-edge-01…';
    connDot.className = 'status-dot loading'; connDot2.className = 'status-dot loading'; liveDot.className = 'live-dot loading';
    updateSelectionInfo(); updateFollowUI();
    // reset pool visual state
    for (var i = 0; i < pool.length; i++) { pool[i]._id = -1; pool[i]._matchKind = ''; pool[i]._sel = false; pool[i].style.display = 'none'; }
    renderedStart = 0; renderedEnd = 0; lastRowKey = null;
    scheduleRender();
    loadInitial();
    setActionStatus('Demo reset.');
  }
  resetDemoBtn.addEventListener('click', resetDemo);

  function setStressMode(on) {
    stressMode = on;
    if (on) {
      normalRateBeforeStress = streamRate || 25;
      streamRate = 500; // temporary stress rate; standard remains 25/s when off
      stressBtn.textContent = 'Stress: 500/s';
      setActionStatus('Stress test on (500 logs/sec). Standard mode is 25/s.');
    } else {
      streamRate = 25;
      rateSel.value = '25';
      stressBtn.textContent = 'Stress Test';
      setActionStatus('Stress test off. Back to 25 logs/sec.');
    }
    stressBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (loaded && streaming) startStreamTimer();
    setStreaming(streaming);
  }
  stressBtn.addEventListener('click', function () { setStressMode(!stressMode); });

  helpBtn.addEventListener('click', function () { if (!helpDialog.open) helpDialog.showModal(); });
  helpClose.addEventListener('click', function () { helpDialog.close(); });
  helpDialog.addEventListener('click', function (e) { if (e.target === helpDialog) helpDialog.close(); });
  aboutDialog.addEventListener('click', function (e) { if (e.target === aboutDialog) aboutDialog.close(); });

  /* ---------------- stat cards ---------------- */
  var cardEls = document.querySelectorAll('.stat-card');
  for (var c = 0; c < cardEls.length; c++) {
    cardEls[c].addEventListener('click', function () {
      var action = this.getAttribute('data-card');
      if (action === 'total') setLevel('ALL');
      else if (action === 'filtered') { searchInput.focus(); searchInput.select(); }
      else if (action === 'dom') flash($('statusBar'));
      else if (action === 'rate') pauseBtn.click();
      else if (action === 'error') setLevel('ERROR');
      else if (action === 'warn') setLevel('WARN');
    });
  }

  /* ---------------- clock ---------------- */
  function tickClock() {
    var d = new Date();
    function p2(x) { return (x < 10 ? '0' : '') + x; }
    liveClock.textContent = p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
  }
  tickClock(); // interval owned by startRuntime()

  /* ---------------- resize ---------------- */
  // ResizeObserver is created/torn down with the runtime (see start/stop);
  // the window-resize fallback listener is inert while stopped because
  // scheduleRender() no-ops when the runtime is not running.
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', scheduleRender);
  }

  /* ---------------- performance stats ---------------- */
  var fpsFrames = 0, fpsLastT = performance.now(), fpsValue = 0;
  function fpsLoop(t) {
    if (!runtimeRunning) return;
    fpsFrames++;
    if (t - fpsLastT >= 1000) { fpsValue = fpsFrames; fpsFrames = 0; fpsLastT = t; }
    fpsRafId = requestAnimationFrame(fpsLoop);
  }

  var lastStatsT = performance.now();
  function statsTick() {
    var now = performance.now();
    var elapsedSec = Math.max((now - lastStatsT) / 1000, 0.001);
    lastStatsT = now;
    var total = logs.length;
    var filtered = view.length;
    stTotal.textContent = fmtNum(total);
    stFiltered.textContent = fmtNum(filtered);
    if (stTotalBar) stTotalBar.textContent = fmtNum(total);
    if (stFilteredBar) stFilteredBar.textContent = fmtNum(filtered);

    // Actual DOM measurement as required.
    var domCount = actualDomRowCount();
    stDomCard.textContent = domCount + ' / 60';
    stDomStatus.textContent = domCount + ' / 60';

    var rate = streaming ? Math.round(incomingThisSecond / elapsedSec) : 0;
    stRate.textContent = streaming ? fmtNum(rate) + ' /s' : '0 /s';
    if (stRateBar) stRateBar.textContent = streaming ? fmtNum(rate) + ' /s' : '0 /s';
    incomingThisSecond = 0;

    stError.textContent = fmtNum(counts.ERROR || 0);
    stWarn.textContent = fmtNum(counts.WARN || 0);
    if (stErrorBar) stErrorBar.textContent = fmtNum(counts.ERROR || 0);
    if (stWarnBar) stWarnBar.textContent = fmtNum(counts.WARN || 0);

    stRange.textContent = filtered
      ? fmtNum(renderedStart + 1) + '–' + fmtNum(renderedEnd) + ' of ' + fmtNum(filtered)
      : '—';
    stFps.textContent = String(fpsValue);
    stRender.textContent = renderMsEma ? renderMsEma.toFixed(2) + ' ms' : '—';
    if (stLastRender) stLastRender.textContent = lastRenderMs ? lastRenderMs.toFixed(2) + ' ms' : '—';
    stScroll.textContent = fmtNum(Math.round(viewport.scrollTop));
    if (performance.memory && performance.memory.usedJSHeapSize) {
      stMem.textContent = (performance.memory.usedJSHeapSize / 1048576).toFixed(1) + ' MB';
    }

    // Live performance indicator (real measurements).
    var perf = 'GOOD';
    var perfClass = 'ok';
    if (!streaming && loaded) { perf = 'PAUSED'; perfClass = 'warn-text'; }
    else if (fpsValue > 0 && fpsValue < 30 || renderMsEma > 12 || domCount > 60) { perf = 'STRESSED'; perfClass = 'warn-text'; }
    if (domCount > 60) { perf = 'DOM LIMIT!'; perfClass = 'err-text'; }
    perfIndicator.textContent = '● ' + perf;
    perfIndicator.className = perfClass;

    // Error-rate sparkline (errors per 500ms sample window).
    var errNow = counts.ERROR || 0;
    var errDelta = errNow - lastErrorTotalForSpark;
    if (errDelta < 0) errDelta = 0;
    lastErrorTotalForSpark = errNow;
    errorRateHistory.push(errDelta);
    if (errorRateHistory.length > 40) errorRateHistory.shift();
    drawSparkline();
  }

  /* ---------------- runtime lifecycle / cleanup ----------------
     stopRuntime() releases everything the app scheduled: stream, clock and
     stats timers, the pending search debounce, both rAF loops and the
     ResizeObserver. Data (logs/view) is intentionally retained so a
     bfcache restore (pageshow, persisted) can resume without regenerating
     the 50k history; streaming resumes only if it was on when stopped. */
  function stopRuntime() {
    if (!runtimeRunning) return;
    runtimeRunning = false;
    resumeStreaming = streaming;
    if (streamTimer) { clearInterval(streamTimer); streamTimer = null; }
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    if (renderRafId) { cancelAnimationFrame(renderRafId); renderRafId = 0; rafQueued = false; }
    if (fpsRafId) { cancelAnimationFrame(fpsRafId); fpsRafId = 0; }
    if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
  }
  function startRuntime() {
    if (runtimeRunning) return;
    runtimeRunning = true;
    tickClock();
    clockTimer = setInterval(tickClock, 1000);
    statsTimer = setInterval(statsTick, 500);
    fpsRafId = requestAnimationFrame(fpsLoop);
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleRender);
      resizeObserver.observe(viewport);
    }
    if (loaded && resumeStreaming && streaming) startStreamTimer();
    scheduleRender();
  }
  window.addEventListener('pagehide', stopRuntime);
  window.addEventListener('pageshow', function (e) { if (e.persisted) startRuntime(); });
  window.LogStreamApp = {
    stop: stopRuntime, start: startRuntime,
    engineStats: function () { return engine.stats(); },
    getVisibleRange: getVisibleRange,
    planWindow: planWindow,
    scrollState: function () {
      return {
        isPinnedToBottom: isPinnedToBottom,
        isProgrammaticScroll: isProgrammaticScroll,
        lastKnownScrollTop: lastKnownScrollTop
      };
    },
    matchState: function () {
      return {
        query: query, regex: regexEnabled, regexError: regexError,
        matchCount: matches.length, currentMatch: currentMatch,
        filteredIndex: currentMatchFilteredIndex,
        originalIndex: currentMatchOriginalIndex,
        activeLevels: activeLevels, filteredCount: view.length
      };
    }
  };

  /* ---------------- initial chunked load ---------------- */
  function loadInitial() {
    var done = 0;
    (function chunk() {
      var batch = engine.generateHistoricalBatch(Math.min(LOAD_CHUNK, INITIAL_COUNT - done));
      for (var i = 0; i < batch.length; i++) appendLog(batch[i]);
      done += batch.length;
      loadBar.style.width = (done / INITIAL_COUNT * 100).toFixed(1) + '%';
      loadText.textContent = 'Generating logs… ' + fmtNum(done) + ' / ' + fmtNum(INITIAL_COUNT);
      loadBarWrap.setAttribute('aria-valuenow', String(done));
      if (done < INITIAL_COUNT) setTimeout(chunk, 0);
      else finishLoad();
    })();
  }

  function finishLoad() {
    loaded = true;
    rebuildView();
    isPinnedToBottom = true;
    updateFollowUI();
    scheduleRender();
    pauseBtn.disabled = false;
    searchInput.disabled = false;
    regexBtn.disabled = false;
    nextBtn.disabled = false;
    prevBtn.disabled = false;
    loadBarWrap.classList.add('done');
    connText.textContent = 'Connected · prod-edge-01';
    setStreaming(true);
    startStreamTimer();
  }

  updateFollowUI();
  assertDomLimit(); // invariant during initialization (pool still empty)
  startRuntime();
  loadInitial();
})();
